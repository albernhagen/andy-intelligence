import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { neverChatAction, type ChatActionArgsCheck, type ChatActionSpec } from "@andy/domain";
import { z } from "zod";
import { registerTools } from "./mcp/tools";
import type { ToolDeps } from "./mcp/tool-deps";
import { projectsOfInput } from "./project-access";

/**
 * Chat with Andy Intelligence's actions (AI-646, ADR-0234): the MCP tools that opted in with
 * `_meta: { chatAction: true }` in their registration. The catalog registers every tool group on a
 * recorder, as the MCP endpoint does for a caller, and keeps those tools' input schemas and
 * handlers, already wrapped in the endpoint's project-access check. So a confirmed proposal runs
 * the very handler MCP runs, as the same actor, with the same checks. A tool on the never-list
 * that opts in stops the catalog (fail closed).
 */

/** Only `create_ticket` may name project AI (platform feedback, ADR-0214); else the anchor's project. */
const PLATFORM_PROJECT = "ai";

/** What a confirmed action returned: its text, and whether the tool reported an error. */
export interface ChatActionOutcome {
  ok: boolean;
  text: string;
}

interface Entry {
  description: string;
  input: z.ZodObject;
  handler: (args: unknown, extra: unknown) => Promise<CallToolResult> | CallToolResult;
}

/**
 * What a proposal acts on, read now: `version`, what a confirm compares (the named ticket's
 * `updatedAt`, or the answered question's status), and `ticketVersion`, the ticket's `updatedAt`
 * for the tool's `ifUpdatedAt`. Not ok: it acts on something outside the chat's project.
 */
export type ChatActionTarget =
  | { ok: true; version: string | null; ticketVersion: string | null }
  | { ok: false; reason: string };

export class ChatActionCatalog {
  private constructor(
    private readonly entries: ReadonlyMap<string, Entry>,
    private readonly tracker: Pick<ToolDeps["tracker"], "getQuestion" | "getTicketByKey">,
  ) {}

  /** The opted-in tools for one caller (`deps.actor`). */
  static of(deps: ToolDeps): ChatActionCatalog {
    const entries = new Map<string, Entry>();
    const recorder = {
      registerTool(
        name: string,
        config: { description?: string; inputSchema?: z.ZodRawShape; _meta?: object },
        handler: Entry["handler"],
      ) {
        const meta = config._meta as { chatAction?: unknown } | undefined;
        if (meta?.chatAction !== true) return;
        if (neverChatAction(name)) throw new Error(`${name} can't be a chat action (ADR-0234)`);
        entries.set(name, {
          description: config.description ?? name,
          input: z.object(config.inputSchema ?? {}),
          handler,
        });
      },
    };
    registerTools(recorder as unknown as McpServer, deps);
    return new ChatActionCatalog(entries, deps.tracker);
  }

  names(): string[] {
    return [...this.entries.keys()].sort();
  }

  /** The tools as the model sees them in `propose_actions`, `ifUpdatedAt` left out. */
  specs(): ChatActionSpec[] {
    return this.names().map((name) => {
      const entry = this.entries.get(name) as Entry;
      const input = this.takesIfUpdatedAt(name)
        ? entry.input.omit({ ifUpdatedAt: true })
        : entry.input;
      const schema = z.toJSONSchema(input, {
        io: "input",
        unrepresentable: "any",
      }) as Record<string, unknown>;
      delete schema.$schema;
      return { name, description: entry.description, argsSchema: schema };
    });
  }

  /** Whether the tool takes `ifUpdatedAt`, which a confirm fills with the anchor's version. */
  takesIfUpdatedAt(tool: string): boolean {
    return Boolean(this.entries.get(tool)?.input.shape.ifUpdatedAt);
  }

  /**
   * The args check for proposals about `projectId`: the tool must be a chat action, its own input
   * schema must accept the args, and every project they name must be that project (or project
   * AI, for `create_ticket` only). `ifUpdatedAt` is never the model's: it is dropped.
   */
  checker(projectId: string): ChatActionArgsCheck {
    return (tool, args) => {
      const entry = this.entries.get(tool);
      if (!entry) return { ok: false, reason: `${tool} isn't an action the chat can propose` };
      const parsed = entry.input.safeParse(args);
      if (!parsed.success) {
        const issues = parsed.error.issues.map(
          (i) => `${i.path.join(".") || "args"}: ${i.message}`,
        );
        return { ok: false, reason: `its args don't fit ${tool}: ${issues.join("; ")}` };
      }
      const { ifUpdatedAt: _dropped, ...checked } = parsed.data;
      const allowed = tool === "create_ticket" ? [projectId, PLATFORM_PROJECT] : [projectId];
      const outside = projectsOfInput(checked).find((t) => !allowed.includes(t.projectId));
      if (outside) {
        return { ok: false, reason: `it names project ${outside.projectId}, outside this chat` };
      }
      return { ok: true, args: checked };
    };
  }

  /**
   * Reads what checked args act on in `projectId`. A question names no project in its args, so
   * `answer_question` is confined here: its question must be in this project (its `siblings` are
   * always in the question's project). A named ticket must exist in this project.
   */
  async target(
    projectId: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<ChatActionTarget> {
    if (tool === "answer_question") {
      const id = String(args.questionId);
      const question = await this.tracker.getQuestion(id);
      if (!question || question.projectId !== projectId) {
        return { ok: false, reason: `question ${id} isn't in this chat's project` };
      }
      return { ok: true, version: `question:${question.status}`, ticketVersion: null };
    }
    if (typeof args.ticket === "string") {
      const ticket = await this.tracker.getTicketByKey(projectId, args.ticket);
      if (!ticket)
        return { ok: false, reason: `ticket ${args.ticket} isn't in this chat's project` };
      return { ok: true, version: ticket.updatedAt, ticketVersion: ticket.updatedAt };
    }
    return { ok: true, version: null, ticketVersion: null };
  }

  /** Runs the tool's MCP handler (project-access check included) with args it already checked. */
  async run(tool: string, args: Record<string, unknown>): Promise<ChatActionOutcome> {
    const entry = this.entries.get(tool);
    if (!entry) return { ok: false, text: `${tool} isn't an action the chat can run` };
    const parsed = entry.input.safeParse(args);
    if (!parsed.success) return { ok: false, text: `its args no longer fit ${tool}` };
    const result = await entry.handler(parsed.data, {});
    const text = result.content
      .flatMap((c) => (c.type === "text" ? [c.text] : []))
      .join("\n")
      .trim();
    return { ok: result.isError !== true, text: text || (result.isError ? "failed" : "done") };
  }
}
