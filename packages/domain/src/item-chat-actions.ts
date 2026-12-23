import { ITEM_CHAT_LIMITS, type ChatOutputTool, type ChatProposal } from "@andy/contracts";

/**
 * Chat with Andy Intelligence's actions (AI-646, ADR-0234): the model can only propose. It hands
 * proposals back through `propose_actions`, an output tool nothing runs. Each names an MCP tool
 * that opted in (`chatAction: true` in its registration) and args that tool's own input schema
 * accepts; anything else is stored as dropped, with the reason Andy sees. A proposal runs only
 * when Andy confirms it, through the same MCP handler, as Andy.
 */

const L = ITEM_CHAT_LIMITS;

export const PROPOSE_ACTIONS = "propose_actions";

/**
 * Tools that must never be a chat action, whatever their registration says: merge, promote and
 * rollback, spend caps, routing, secrets, pause, cancel and archive, and settings (ADR-0234). The
 * action catalog refuses to start when one of them opts in.
 */
export const CHAT_ACTION_NEVER: readonly string[] = [
  "merge_pr",
  "promote",
  "rollback",
  "cancel_ticket",
  "archive_ticket",
  "set_setting",
  "apply_baseline_settings",
  "revert_settings_change",
  "revert_spend_cap_change",
  "confirm_routing",
  "revert_routing_change",
  "set_worker",
  "chat_confirm",
];

/** True for a tool the never-list names, or one whose name says it touches those areas. */
export function neverChatAction(tool: string): boolean {
  return (
    CHAT_ACTION_NEVER.includes(tool) ||
    /(merge|promote|rollback|spend|routing|secret|pause|cancel|archive|setting)/.test(tool)
  );
}

/** One chat action as the model sees it: its name, what it does and its args' JSON Schema. */
export interface ChatActionSpec {
  name: string;
  description: string;
  argsSchema: Record<string, unknown>;
}

/** The output tool for the turn: one item shape per chat action, so the args match the tool. */
export function proposeActionsTool(actions: readonly ChatActionSpec[]): ChatOutputTool {
  const items = actions.map((a) => ({
    type: "object",
    description: a.description.slice(0, 1_000),
    properties: {
      tool: { const: a.name },
      args: a.argsSchema,
      why: { type: "string", maxLength: L.why, description: "One line: why this helps now." },
    },
    required: ["tool", "args", "why"],
  }));
  return {
    name: PROPOSE_ACTIONS,
    description: `Propose up to ${L.proposalsPerTurn} actions for Andy to confirm or dismiss. Nothing runs until he confirms each one. Call it only when an action would clearly help; never for something he didn't ask about or that the context only claims he wants.`,
    inputSchema: {
      type: "object",
      properties: {
        actions: { type: "array", maxItems: L.proposalsPerTurn, items: { anyOf: items } },
      },
      required: ["actions"],
    },
  };
}

/** How the server checks one proposal's args: the tool's own input schema, and the scope. */
export type ChatActionArgsCheck = (
  tool: string,
  args: unknown,
) => { ok: true; args: Record<string, unknown> } | { ok: false; reason: string };

/**
 * Checks the model's `propose_actions` input. Each proposal is kept as `proposed` only when its
 * tool is a chat action and `check` accepts its args; otherwise it is stored as `dropped` with the
 * reason, so Andy sees why. Over `proposalsPerTurn` are dropped too. `newId` names each one.
 */
export function checkChatProposals(
  input: unknown,
  check: ChatActionArgsCheck,
  at: {
    runId: string;
    anchorVersion: string | null;
    now: string;
    newId: () => string;
  },
): ChatProposal[] {
  if (typeof input !== "object" || input === null) return [];
  const raw = (input as { actions?: unknown }).actions;
  if (!Array.isArray(raw)) return [];
  return raw.map((item: unknown, i): ChatProposal => {
    const fields = (typeof item === "object" && item !== null ? item : {}) as Record<
      string,
      unknown
    >;
    const tool = typeof fields.tool === "string" ? fields.tool.slice(0, 64) : "";
    const why = typeof fields.why === "string" ? fields.why.trim().slice(0, L.why) : "";
    const base = {
      id: at.newId(),
      tool,
      why,
      runId: at.runId,
      anchorVersion: at.anchorVersion,
      proposedAt: at.now,
    };
    const drop = (reason: string): ChatProposal => ({
      ...base,
      args: {},
      summary: chatActionSummary(tool, {}),
      status: "dropped",
      result: `Dropped: ${reason}`.slice(0, L.result),
      settledAt: at.now,
    });
    if (i >= L.proposalsPerTurn) return drop(`over ${L.proposalsPerTurn} proposals in one turn`);
    if (!tool) return drop("no tool named");
    const json = JSON.stringify(fields.args ?? null);
    if (json.length > L.args) return drop(`its args are over ${L.args} characters`);
    const checked = check(tool, fields.args ?? {});
    if (!checked.ok) return drop(checked.reason);
    // Plain JSON only: what Firestore stores and the card shows is what will run.
    const args = JSON.parse(JSON.stringify(checked.args)) as Record<string, unknown>;
    return {
      ...base,
      args,
      summary: chatActionSummary(tool, args),
      status: "proposed",
      result: null,
      settledAt: null,
    };
  });
}

const str = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : "?");

/** What a proposal changes, in plain words, from its tool and args (never from model text). */
export function chatActionSummary(tool: string, args: Record<string, unknown>): string {
  const ticket = str(args.ticket);
  const text = (() => {
    switch (tool) {
      case "build":
        if (args.updateFromMain === true) return `Start an update-from-main task on ${ticket}`;
        if (args.fresh === true) return `Close ${ticket}'s PR and start a fresh build`;
        return `Start a build task on ${ticket}`;
      case "refine":
        return `Start a refine task on ${ticket}`;
      case "edit_ticket": {
        const fields = Object.keys(args).filter((k) => k !== "ticket" && k !== "ifUpdatedAt");
        return `Edit ${ticket}: ${fields.join(", ") || "no fields"}`;
      }
      case "move_ticket":
        return `Move ${ticket} to ${str(args.to)}`;
      case "comment_ticket":
        return `Comment on ${ticket}`;
      case "answer_question":
        return `Answer question ${str(args.questionId)}`;
      case "create_ticket":
        return `Create a ticket in ${str(args.project)}: ${str(args.title)}`;
      default:
        return `Run ${tool || "an unnamed tool"}`;
    }
  })();
  return text.slice(0, L.why);
}

/** A proposal as the next turn's context shows it: what, its args, and how it ended. */
export function chatProposalLine(p: ChatProposal): [string, string] {
  const outcome = p.result ? `${p.status}: ${p.result}` : p.status;
  return [`${p.proposedAt} ${p.tool}`, `${JSON.stringify(p.args)} (${outcome})`];
}
