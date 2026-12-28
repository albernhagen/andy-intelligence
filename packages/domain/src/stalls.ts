import {
  STALL_BLOCKED_MAX,
  type FoundStall,
  type Run,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { isHaltingTicket } from "./critical-blockers";
import { pullRequestRef, waitingRun } from "./waiting-merges";

/**
 * Stalled tickets and PRs (AI-987): open work that has quietly stopped. Pure; `StallCheck` gathers
 * the inputs every hour and stores the result. Report-only: nothing is restarted.
 *
 * An open ticket (In progress, Ready for review or Verifying, not an epic) or its open PR moves
 * when an agent task of it is running or queued (a start waiting for a free slot counts), when a
 * dated wait resumes the project on its own (GitHub's API limit or the quota resetting), or when
 * its PR waits only for Andy's merge (a kept path: `waitingRun`). Anything else idle longer than
 * `STALL_MS` is a stall. A ticket with a halting blocker (`isHaltingTicket`) is never one: the
 * critical section already shows it.
 *
 * Chains: Ready tickets blocked, directly or through other Ready tickets, by a stalled ticket are
 * listed under that stall and never counted on their own (MEDI-17 to MEDI-20 behind MEDI-16). A
 * Ready ticket with no stalled blocker is waiting for a slot, which the project's own stall
 * (`project-stall.ts`) covers.
 */

/** How long open work may sit with nothing moving it before it is a stall. */
export const STALL_MS = 2 * 3_600_000;

/** The stages where a ticket is open work something should be moving. */
export const STALL_STAGES: ReadonlySet<Stage> = new Set<Stage>([
  "in_progress",
  "ready_for_review",
  "verifying",
]);

/** Whether the ticket is open work the stall rule judges. */
export const isStallCandidate = (t: Ticket): boolean =>
  !t.archived && t.type !== "epic" && STALL_STAGES.has(t.stage);

/** A task running or queued now. */
const isActive = (r: Pick<Run, "status">) => r.status === "queued" || r.status === "running";

/**
 * Why the ticket isn't a stall before its own agent tasks are read, from facts the check reads
 * once per project; null: it may be one, so read its tasks.
 */
export function movingWithoutReads(
  ticket: Ticket,
  activeTickets: ReadonlySet<string>,
  resumesAt: string | null,
  now: Date,
): "not_open" | "halting" | "task" | "dated_wait" | "recent" | null {
  if (!isStallCandidate(ticket)) return "not_open";
  if (isHaltingTicket(ticket)) return "halting";
  if (activeTickets.has(ticket.id) || ticket.queuedStep !== null) return "task";
  if (resumesAt !== null && Date.parse(resumesAt) > now.getTime()) return "dated_wait";
  if (now.getTime() - Date.parse(ticket.updatedAt) <= STALL_MS) return "recent";
  return null;
}

/** The ticket's last activity: its last change or its newest agent task's start or end. */
export function idleSinceOf(ticket: Pick<Ticket, "updatedAt">, runs: readonly Run[]): string {
  const times = runs.flatMap((r) => [r.createdAt, r.startedAt, r.endedAt]);
  return [ticket.updatedAt, ...times]
    .filter((at): at is string => at !== null)
    .reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}

/** The number of the ticket's newest PR from an agent task, or null. Runs are newest first. */
function prNumberOf(runs: readonly Run[]): number | null {
  const url = runs.find((r) => r.links.pullRequest)?.links.pullRequest;
  return url ? (pullRequestRef(url)?.number ?? null) : null;
}

/**
 * The ticket's stall, or null when something moves it, from its agent tasks (newest first).
 * `movingWithoutReads` must have returned null for it; blocked tickets are added by `withChains`.
 * AI-1327: `linkedOpenPr` is the number of the PR the ticket links when that PR is open (a session
 * PR has no agent task); it wins over an agent task's PR, so a stall never reads as "no PR" while
 * one is open.
 */
export function stallOf(
  ticket: Ticket,
  runs: readonly Run[],
  now: Date,
  linkedOpenPr: number | null = null,
): FoundStall | null {
  if (runs.some(isActive)) return null;
  if (waitingRun(runs)) return null;
  const idleSince = idleSinceOf(ticket, runs);
  if (now.getTime() - Date.parse(idleSince) <= STALL_MS) return null;
  return {
    ticketId: ticket.id,
    ticketKey: ticket.key,
    stage: ticket.stage,
    prNumber: linkedOpenPr ?? prNumberOf(runs),
    idleSince,
    blocked: [],
  };
}

/**
 * The stalls with the Ready tickets each one blocks: a Ready ticket whose blocker is stalled, or
 * is a Ready ticket already listed under a stall, goes under that stall (the first blocker found
 * that leads to one). Each Ready ticket is listed once.
 */
export function withChains(
  stalls: readonly FoundStall[],
  tickets: readonly Ticket[],
): FoundStall[] {
  const ready = tickets.filter((t) => t.stage === "ready" && !t.archived && t.type !== "epic");
  // A blocker is named by id or, on some tickets, by key (`openBlockers`).
  const idOf = new Map<string, string>(
    tickets.flatMap((t) => [
      [t.id, t.id],
      [t.key, t.id],
    ]),
  );
  // Each stalled or listed ticket's id, mapped to the list of the stall it is under.
  const lists = stalls.map((): string[] => []);
  const under = new Map<string, string[]>();
  stalls.forEach((s, i) => under.set(s.ticketId, lists[i] ?? []));
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of ready) {
      if (under.has(t.id)) continue;
      const list = t.blockedBy.map((ref) => under.get(idOf.get(ref) ?? "")).find(Boolean);
      if (!list) continue;
      under.set(t.id, list);
      list.push(t.key);
      grew = true;
    }
  }
  const byKey = (a: string, b: string) => a.localeCompare(b, "en", { numeric: true });
  return stalls.map((s, i) => ({
    ...s,
    blocked: (lists[i] ?? []).sort(byKey).slice(0, STALL_BLOCKED_MAX),
  }));
}
