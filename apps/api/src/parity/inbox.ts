import type { ParityEntry } from "./types";
import { P } from "./paths";

/**
 * The Needs-you inbox and what acts on it: answering, Autopilot and Do all, security bumps, manual
 * updates and merges. Part of the parity registry (`../parity.ts`, AI-300).
 */

const DO_ALL = ["POST /api/needs-you/do-all/preview", "POST /api/needs-you/do-all/run"];

export const INBOX_PARITY: readonly ParityEntry[] = [
  {
    action:
      "Needs-you inbox, with Waiting for your merge (AI-218), Security alerts (AI-498) and Reviews (AI-591); answer a question",
    routes: ["GET /api/needs-you", "POST /api/questions/:questionId/answer"],
    tools: ["list_needs_me", "answer_question"],
  },
  {
    action:
      "See what Autopilot did on a project, undo one of its actions (AI-717), and run Do all on a routine Needs-you group through its rules (AI-925)",
    routes: [`GET ${P}/autopilot`, `POST ${P}/autopilot/actions/:actionId/undo`, ...DO_ALL],
    tools: ["list_autopilot_actions", "undo_autopilot_action", "act_on_group"],
  },
  {
    action: "Start a security bump for an alert group by hand (AI-518)",
    routes: [`POST ${P}/dependency-bumps`],
    tools: ["start_bump"],
  },
  {
    action: "Open a platform manual update ticket by hand (AI-522)",
    routes: [`POST ${P}/catch-ups`],
    tools: ["start_catch_up"],
  },
  {
    action: "Merge a PR through the repo's merge queue (AI-220, AI-388)",
    routes: [`POST ${P}/merges`],
    tools: ["merge_pr"],
    note: "Only the web route carries Andy's approval, which waives what the merge mode keeps for him (ADR-0157); merge_pr follows the mode, since coordinator sessions call it with Andy's MCP grant.",
  },
];
