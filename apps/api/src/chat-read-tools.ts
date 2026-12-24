import type { ChatReadTool, ChatReadTools, EventActor } from "@andy/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { registerBoardTools } from "./mcp/tools-board";
import { registerCoreTools } from "./mcp/tools-core";
import { registerHistoryTools } from "./mcp/tools-history";
import { registerMilestoneMapTools } from "./mcp/tools-milestone-map";
import { withProjectAccess } from "./mcp/tools";
import { run, type ToolDeps, type ToolServices } from "./mcp/tool-deps";
import type { ProjectAccess } from "./project-access";

/**
 * Chat with Andy Intelligence's read tools (AI-648, ADR-0234): MCP tools the server runs inside a
 * chat turn, through the same handlers and the same project-access check (`withProjectAccess`)
 * as an MCP call by the same caller. Only the tools named in `CHAT_READ_TOOLS`; each must carry
 * MCP's read-only hint, or be listed in `READ_ONLY_HERE` with why it writes nothing here.
 *
 * Output is the tool's result as compact JSON (or its error text): untrusted data, which the
 * model adapter cuts to the turn's cap. Inputs come from the model: each is checked with the
 * tool's own schema before its handler runs, as the MCP server does.
 *
 * Read-through caches (the ticket snapshot, cost totals rebuilt from task records) may fill as
 * any web or MCP read fills them; no ticket, task, question, setting or bump changes.
 */

/** The tools a chat turn may call, in the order offered. */
export const CHAT_READ_TOOLS = [
  "status",
  "get_run",
  "run_log",
  "ticket_history",
  "list_needs_me",
  "board",
  "milestone_map",
] as const;

/** Listed tools whose MCP version may write, and why the chat's doesn't. */
const READ_ONLY_HERE: Readonly<Record<string, string>> = {
  list_needs_me:
    "Its one write is starting due security bumps (AI-518); here alerts come from the plain reader (`alertCounts`), so it starts none.",
};

type Handler = (...args: unknown[]) => Promise<CallToolResult> | CallToolResult;

interface Captured {
  tool: ChatReadTool;
  schema: z.ZodType | null;
  handler: Handler;
}

/**
 * The deps a chat turn's tools run with: the app's services as `actor`, with every write path
 * those tools could take switched off (alerts read without starting bumps).
 */
export function chatReadDeps(
  services: ToolServices,
  actor: EventActor,
  projectAccess: ProjectAccess,
): ToolDeps {
  return {
    ...services,
    dependencyAlerts: services.alertCounts ?? null,
    dependencyBumps: null,
    catchUps: null,
    email: "",
    actor,
    projectAccess,
  };
}

/**
 * The read tools for one caller: their definitions and a runner that never throws. The deps are
 * always `chatReadDeps`, so no caller can hand in a write path.
 */
export function chatReadTools(
  services: ToolServices,
  actor: EventActor,
  projectAccess: ProjectAccess,
): ChatReadTools {
  const deps = chatReadDeps(services, actor, projectAccess);
  const names: ReadonlySet<string> = new Set(CHAT_READ_TOOLS);
  const captured = new Map<string, Captured>();
  const capture = {
    registerTool(
      name: string,
      config: { description?: string; inputSchema?: z.ZodRawShape; annotations?: object },
      handler: Handler,
    ) {
      if (!names.has(name)) return;
      const readOnly = (config.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint;
      if (readOnly !== true && !(name in READ_ONLY_HERE)) {
        throw new Error(`chat read tool ${name} is not read-only`);
      }
      const schema = config.inputSchema ? z.object(config.inputSchema) : null;
      const inputSchema: Record<string, unknown> = schema
        ? z.toJSONSchema(schema, { io: "input", unrepresentable: "any" })
        : { type: "object", properties: {} };
      delete inputSchema.$schema;
      captured.set(name, {
        tool: { name, description: config.description ?? name, inputSchema },
        schema,
        handler,
      });
    },
  };
  // The MCP server's own project-access wrapper sits between the model and every handler.
  const server = withProjectAccess(capture as unknown as McpServer, deps.projectAccess, deps.actor);
  registerCoreTools(server, deps, run);
  registerHistoryTools(server, deps, run);
  registerBoardTools(server, deps, run);
  registerMilestoneMapTools(server, deps, run);

  const tools = CHAT_READ_TOOLS.flatMap((n) => captured.get(n)?.tool ?? []);
  return {
    tools,
    call: async (name, input) => {
      const entry = captured.get(name);
      if (!entry) return { text: `no read tool ${name}`, isError: true };
      try {
        let result: CallToolResult;
        if (entry.schema) {
          const parsed = entry.schema.safeParse(input ?? {});
          if (!parsed.success) {
            const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
            return { text: `invalid input: ${issues.join("; ")}`, isError: true };
          }
          result = await entry.handler(parsed.data, {});
        } else {
          result = await entry.handler({});
        }
        return { text: resultText(result), isError: result.isError === true };
      } catch (err) {
        console.error(
          JSON.stringify({
            severity: "ERROR",
            component: "chat-read-tools",
            message: "chat read tool failed",
            tool: name,
            error: String(err),
          }),
        );
        return { text: "internal error", isError: true };
      }
    },
  };
}

/** A result as the model reads it: compact JSON, else the first text (an error's message). */
function resultText(result: CallToolResult): string {
  if (!result.isError && result.structuredContent) return JSON.stringify(result.structuredContent);
  const first = result.content.find((c) => c.type === "text");
  return first?.type === "text" ? first.text : "";
}
