import type { OAuthGrantStore } from "@andy/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { Hono, MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { actorOf, type AuthEnv } from "../auth";
import type { ProjectAccess } from "../project-access";
import { noteProject, noteTool } from "../read-meter";
import { mcpUrls } from "./oauth";
import type { FixedWindowLimiter } from "./rate-limit";
import { hashToken, isTokenShaped } from "./tokens";
import { registerTools } from "./tools";
import type { ToolServices } from "./tool-deps";

const MCP_BODY_BYTES = 256 * 1024;

export interface McpEndpointDeps {
  publicUrl: string;
  grants: OAuthGrantStore;
  allowedEmails: ReadonlySet<string>;
  version: string;
  /** Caps grant-store lookups callers can trigger without a valid token (ADR-0028). */
  lookups: FixedWindowLimiter;
  /** The app's shared services: every tool call uses these (AI-145). */
  services: ToolServices;
  /** The app's project-access check (AI-252: M8.3), the same one `/api` uses. */
  projectAccess: ProjectAccess;
}

/**
 * Accepts only access tokens this server issued for the MCP resource, and re-checks the
 * allow-list on every request, so removing an email revokes its tokens. Any failure is a
 * 401 that points the client at the resource metadata, which starts (re-)authorization.
 */
export function requireMcpToken(deps: McpEndpointDeps): MiddlewareHandler<AuthEnv> {
  const urls = mcpUrls(deps.publicUrl);
  return async (c, next) => {
    const match = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    const token = match?.[1] && isTokenShaped(match[1]) ? match[1] : null;
    if (token && !deps.lookups.tryTake()) {
      // Once per window per instance, so a flood can't flood the logs (ADR-0028).
      if (deps.lookups.firstRefusalInWindow())
        console.log(
          JSON.stringify({
            severity: "WARNING",
            message: "mcp request rate limited",
            component: "mcp-oauth",
            path: c.req.path,
          }),
        );
      c.header("retry-after", "60");
      return c.json({ error: "rate_limited" }, 429);
    }
    const grant = token ? await deps.grants.get(hashToken(token)) : null;
    if (
      !grant ||
      grant.kind !== "access" ||
      grant.resource !== urls.resource ||
      !deps.allowedEmails.has(grant.email.toLowerCase())
    ) {
      const error = match ? ', error="invalid_token"' : "";
      c.header("www-authenticate", `Bearer resource_metadata="${urls.resourceMetadata}"${error}`);
      return c.json({ error: "unauthenticated" }, 401);
    }
    c.set("identity", { uid: grant.uid, email: grant.email, emailVerified: true });
    await next();
    return undefined;
  };
}

/**
 * Each tool, when it runs, names itself for the request's read log (AI-315). It runs after
 * sign-in and the body cap, so the meter does no work on an unauthenticated request.
 */
function withToolNames(server: McpServer): McpServer {
  const register = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: never, cb: (...args: unknown[]) => unknown) =>
    register(name, config, ((...args: unknown[]) => {
      noteTool(name);
      // AI-1060: its GitHub calls count for the project it names (or its ticket's).
      const project = projectOfToolArgs(args[0]);
      if (project) noteProject(project);
      return cb(...args);
    }) as never)) as typeof server.registerTool;
  return server;
}

/** The project id a tool's arguments name: `project` ("AI"), else `ticket`'s key ("AI-42"). */
export function projectOfToolArgs(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const { project, ticket } = input as { project?: unknown; ticket?: unknown };
  const key =
    typeof project === "string"
      ? project.trim()
      : typeof ticket === "string"
        ? (/^([A-Za-z][A-Za-z0-9]{0,9})-\d+$/.exec(ticket.trim())?.[1] ?? "")
        : "";
  const id = key.toLowerCase();
  return /^[a-z][a-z0-9]{0,9}$/.test(id) ? id : null;
}

/** MCP tools that run a whole chat turn when called with a message (AI-436, AI-742). */
const CHAT_TURN_TOOLS: readonly unknown[] = [
  "refine_chat",
  // AI-742: Ask for changes.
  "ask_for_changes",
  // AI-645: Chat with Andy Intelligence.
  "chat",
];

/** Tools that may run a direct epic draft turn whatever their arguments (AI-527). */
const EPIC_DRAFT_TOOLS: readonly unknown[] = [
  "start_epic_breakdown",
  "reject_epic_breakdown",
  "answer_question",
];

/**
 * Whether a JSON-RPC body (one message or a batch) calls a chat tool with a message, or drafts an
 * epic's tickets (AI-527: a direct turn when chat is on; an answer may redraft one too).
 */
export function runsChatTurn(body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some((m) => {
    const call = m as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
    const args = call?.params?.arguments as { message?: unknown } | null | undefined;
    if (call?.method !== "tools/call") return false;
    if (EPIC_DRAFT_TOOLS.includes(call.params?.name)) return true;
    return CHAT_TURN_TOOLS.includes(call.params?.name) && typeof args?.message === "string";
  });
}

/**
 * Remote MCP endpoint (Streamable HTTP, stateless: a new server per request, so any Cloud
 * Run instance can answer). Tools: tools.ts (M1.4: MCP core tools).
 */
export function registerMcpEndpoint(app: Hono<AuthEnv>, deps: McpEndpointDeps) {
  app.use("/mcp", requireMcpToken(deps));
  app.use(
    "/mcp",
    bodyLimit({
      maxSize: MCP_BODY_BYTES,
      onError: (c) => c.json({ error: "request body too large" }, 413),
    }),
  );
  app.all("/mcp", async (c) => {
    const identity = c.get("identity");
    const server = withToolNames(
      new McpServer({ name: "andy-intelligence", version: deps.version }),
    );
    registerTools(server, {
      ...deps.services,
      email: identity.email,
      actor: actorOf(identity),
      projectAccess: deps.projectAccess,
    });
    // No sessionIdGenerator: stateless mode, a fresh transport per request.
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    await server.connect(transport);
    // AI-421, AI-432, AI-433, AI-434: only a chat tool call that sends a message runs a whole chat turn before it
    // answers, so only it gets the longer deadline. The body is already under the body limit.
    if (
      c.req.method === "POST" &&
      runsChatTurn(
        await c.req.raw
          .clone()
          .json()
          .catch(() => null),
      )
    )
      c.get("extendDeadline")?.();
    return transport.handleRequest(c.req.raw);
  });
}
