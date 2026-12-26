import type { BoardTicket, Ticket } from "@andy/contracts";

/**
 * Fixed work views (ADR-0108 decision 5, AI-187): presets in code that narrow a board to the
 * open tickets waiting on someone. Nothing is stored per user; there is no editor.
 */
export const WORK_VIEWS = [
  "needs-me",
  "can-pick",
  "new",
  "mine",
  "agents",
  "blocked",
  "in-review",
] as const;
export type WorkView = (typeof WORK_VIEWS)[number];

export const WORK_VIEW_LABELS: Record<WorkView, string> = {
  "needs-me": "Needs you",
  "can-pick": "Can pick",
  new: "New",
  mine: "Mine",
  agents: "Agents",
  blocked: "Blocked",
  "in-review": "In review",
};

/** A view name from a URL; anything else (missing, unknown, wrong type) is null: all tickets. */
export function parseWorkView(value: unknown): WorkView | null {
  return typeof value === "string" && (WORK_VIEWS as readonly string[]).includes(value)
    ? (value as WorkView)
    : null;
}

/** Not Done, Cancelled or archived: only these are in any view. */
export const isOpenTicket = (t: Ticket) =>
  !t.archived && t.stage !== "done" && t.stage !== "cancelled";

/**
 * The views an open ticket is in (none for a closed one). `byId` holds the board's tickets, for
 * blockers: a blocker counts until it is Done (ADR-0108), so a Cancelled blocker keeps the ticket
 * in Blocked until someone removes it; the card's "Blocked by" marker ignores it.
 * Needs you matches the Needs-you inbox (an open question or the API's flag, AI-40) plus a
 * ticket whose worker is still to be picked (ADR-0082). An epic never runs, so it is never
 * Mine or Agents; a session-held ticket is in Agents (AI-1267). Can pick (AI-986): an idea (Backlog, not Up next) Andy can move to Up next now:
 * nothing unfinished blocks it and no question or flag waits on him. New (AI-986):
 * created in the last `NEW_TICKET_DAYS` days, so fresh arrivals (a managed project's platform
 * feedback, a bump) can be found among old ideas.
 */
export function workViews(
  ticket: BoardTicket,
  byId: ReadonlyMap<string, Ticket>,
  now: number = Date.now(),
): WorkView[] {
  if (!isOpenTicket(ticket)) return [];
  const { worker, openQuestions } = ticket.summary;
  const runs = ticket.type !== "epic";
  const waitsOnAndy = openQuestions > 0 || ticket.needsAttention;
  const needsMe = waitsOnAndy || (runs && worker === "ask");
  const blocked = hasBlockerNotDone(ticket, byId);
  const tests: [WorkView, boolean][] = [
    ["needs-me", needsMe],
    // Moving an idea to Up next needs no worker, so a worker still to pick doesn't stop it.
    ["can-pick", runs && isIdea(ticket) && !waitsOnAndy && !blocked],
    // Epics get no card on the board (AI-403), so New never lists one.
    ["new", runs && isNewTicket(ticket, now)],
    ["mine", runs && worker === "me"],
    // AI-1267: a session-held ticket counts with the agents' work, never as Andy's.
    ["agents", runs && (worker === "agent" || worker === "session")],
    ["blocked", blocked],
    ["in-review", ticket.stage === "ready_for_review"],
  ];
  return tests.filter(([, on]) => on).map(([view]) => view);
}

/** How long a ticket counts as New (AI-986). */
export const NEW_TICKET_DAYS = 7;

/** Created in the last `NEW_TICKET_DAYS` days; a ticket without a readable date isn't new. */
export function isNewTicket(ticket: Pick<Ticket, "createdAt">, now: number = Date.now()): boolean {
  const created = Date.parse(ticket.createdAt);
  return Number.isFinite(created) && now - created < NEW_TICKET_DAYS * 86_400_000;
}

/** In Backlog's Ideas part: nothing runs until it moves to Up next (ADR-0075). */
const isIdea = (t: Ticket) => t.stage === "backlog" && t.upNextRank === null;

/**
 * Where a Backlog ticket is on its way to Ready (AI-986), so the board can say refined or not:
 * `needs-you` an open question or a flag waits on Andy; `refining` a refine task is queued or
 * running; `refined` its Ready checklist is met; `not-refined` none of these (an idea not yet
 * moved to Up next, or one refine hasn't finished). Null outside Backlog.
 */
export type RefineState = "needs-you" | "refining" | "refined" | "not-refined";

export function refineState(ticket: BoardTicket): RefineState | null {
  if (ticket.stage !== "backlog") return null;
  if (ticket.summary.openQuestions > 0 || ticket.needsAttention) return "needs-you";
  if (ticket.summary.run?.step === "refine") return "refining";
  return ticket.dorStatus === "met" ? "refined" : "not-refined";
}

/** Entries are keys, or ids written before AI-96; a blocker in another project isn't on the board. */
function hasBlockerNotDone(ticket: Ticket, byId: ReadonlyMap<string, Ticket>): boolean {
  const find = (ref: string) => byId.get(ref) ?? [...byId.values()].find((t) => t.key === ref);
  return ticket.blockedBy.some((ref) => {
    const blocker = find(ref);
    return !!blocker && blocker.stage !== "done";
  });
}

/** Open tickets per view, for the chips' counts. */
export function workViewCounts(
  tickets: readonly BoardTicket[],
  byId: ReadonlyMap<string, Ticket>,
  now: number = Date.now(),
): Record<WorkView, number> {
  const counts = Object.fromEntries(WORK_VIEWS.map((v) => [v, 0])) as Record<WorkView, number>;
  for (const t of tickets) for (const v of workViews(t, byId, now)) counts[v]++;
  return counts;
}

/**
 * The Needs-you chip's number and its named parts (AI-347). `tickets` is what the header and
 * inbox count for the same tickets: an open question or the API's flag on a ticket not archived
 * or cancelled; a Done one counts only with an open question, as `stale` (part of `tickets`, but
 * not in the view, which lists open tickets). `toPickWorker`: open tickets in the view only because
 * their worker is still to be picked (ADR-0082); the inbox leaves them out, so they are not in
 * `tickets`.
 */
export type NeedsYouParts = { tickets: number; stale: number; toPickWorker: number };

export function needsYouParts(tickets: readonly BoardTicket[]): NeedsYouParts {
  const parts: NeedsYouParts = { tickets: 0, stale: 0, toPickWorker: 0 };
  for (const t of tickets) {
    if (t.archived || t.stage === "cancelled") continue;
    const questions = t.summary.openQuestions > 0;
    if (t.stage === "done") {
      if (questions) {
        parts.tickets++;
        parts.stale++;
      }
    } else if (questions || t.needsAttention) parts.tickets++;
    else if (t.type !== "epic" && t.summary.worker === "ask") parts.toPickWorker++;
  }
  return parts;
}

/** Adds one project's parts to a running total. */
export const addNeedsYouParts = (a: NeedsYouParts, b: NeedsYouParts): NeedsYouParts => ({
  tickets: a.tickets + b.tickets,
  stale: a.stale + b.stale,
  toPickWorker: a.toPickWorker + b.toPickWorker,
});
