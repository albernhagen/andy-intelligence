import type { ParityEntry } from "./types";
import { P, T } from "./paths";

/**
 * Tickets and the board: create, edit, move, refine and build, agent tasks, what each waits on,
 * Ideas and New. Part of the parity registry (`../parity.ts`, AI-300).
 */

export const TICKET_PARITY: readonly ParityEntry[] = [
  {
    action: "The board, every stage",
    routes: [`GET ${P}/board`],
    tools: ["board"],
  },
  {
    action:
      "Board → Ideas: read the latest ideas review, or review every idea now (AI-1292): Up next, keep or drop per idea",
    routes: [`GET ${P}/ideas/review`, `POST ${P}/ideas/review`],
    tools: ["review_ideas"],
  },
  {
    action: "New: draft a ticket from a description, before creating it (AI-916, AI-1005)",
    routes: [`POST ${P}/new/sort`],
    tools: ["sort_new_work"],
  },
  {
    action:
      "Ticket: refine it in a chat with Claude, read the chat, start over, apply its proposal to the ticket (AI-436)",
    routes: [
      `POST ${T}/refine-chat`,
      `GET ${T}/refine-chat`,
      `DELETE ${T}/refine-chat`,
      `POST ${T}/refine-chat/apply`,
    ],
    tools: ["refine_chat", "refine_chat_reset", "refine_chat_apply"],
    note: "The web streams the reply as it is written (server-sent events); refine_chat returns it whole.",
  },
  {
    action: "Ticket: create, list, read, edit, parent, comment, ask a question",
    routes: [
      `POST ${P}/tickets`,
      `GET ${P}/tickets`,
      `GET ${T}`,
      "GET /api/tickets/:key",
      `GET ${T}/readiness`,
      `GET ${T}/questions`,
      `POST ${T}/questions`,
      `PATCH ${T}`,
      `POST ${T}/comments`,
    ],
    tools: [
      "create_ticket",
      "status",
      "list_work",
      "edit_ticket",
      "set_ticket_parent",
      "comment_ticket",
      "ask_question",
    ],
  },
  {
    action: "Ticket: move, rank, Up next, cancel, archive",
    routes: [
      `POST ${T}/stage`,
      `POST ${T}/up-next`,
      `POST ${P}/up-next`,
      `POST ${T}/cancel`,
      `POST ${T}/archive`,
    ],
    tools: ["move_ticket", "set_up_next", "reorder_ticket", "cancel_ticket", "archive_ticket"],
  },
  {
    action: "Assumptions: accept, promote",
    routes: [
      `POST ${T}/assumptions/:assumptionId/accept`,
      `POST ${T}/assumptions/:assumptionId/promote`,
    ],
    tools: ["accept_assumption", "promote_assumption"],
  },
  {
    action: "Epic: its tickets and progress; recompute its stage (AI-865)",
    routes: [`GET ${T}/epic`, `POST ${T}/recompute-stage`],
    tools: ["status", "recompute_epic_stage"],
  },
  {
    action:
      "Start refine or build; have the platform fix a platform failure (AI-952); build fresh after fix tasks ran out (AI-866); one more update from main after the daily cap (AI-658)",
    routes: [
      `POST ${T}/runs`,
      `POST ${T}/platform-fix`,
      `POST ${T}/fresh-build`,
      `POST ${T}/update-start`,
    ],
    tools: ["refine", "build", "fix_platform"],
  },
  {
    action: "Worker",
    routes: [`GET ${T}/worker`, `PUT ${T}/worker`],
    tools: ["status", "set_worker"],
  },
  {
    action: "Ticket history and agent tasks",
    routes: [`GET ${T}/events`, `GET ${T}/runs`, `GET ${P}/runs/:runId`],
    tools: ["ticket_history", "list_runs", "get_run"],
  },
  {
    action: "An agent task's log tail",
    routes: [],
    tools: ["run_log"],
    oneSide:
      "The agent task page links to the full log on GitHub; Claude and the chat read its end over MCP (AI-1176).",
  },
  {
    action: "Which layer set worker, tier and route",
    routes: [`GET ${T}/routing`],
    tools: ["status"],
  },
  {
    action: "Ranked Ready list",
    routes: [`GET ${P}/ready`],
    tools: ["list_ready"],
    note: "AI-343 removed the web Ready page: the board's Ready lane filters by size, risk and confidence with the same rule (matchesReadyFilters), and /ready opens the board. Cards show the scores and the ticket panel the reasons, so no web list repeats them. The route and list_ready stay.",
  },
  {
    action: "What each in-review PR waits on (AI-549)",
    routes: [`GET ${P}/pr-waits`],
    tools: ["status"],
    note: "The board's cards read the project's list; MCP status returns one ticket's prWait.",
  },
  {
    action: "What each ticket of an epic waits on and its merge queue place (AI-861)",
    routes: [`GET ${P}/epic-waits`],
    tools: ["status"],
    note: "The board's cards read every epic's at once; MCP status returns one epic's children (AI-860).",
  },
];
