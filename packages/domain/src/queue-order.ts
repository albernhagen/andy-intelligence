import {
  MERGE_QUEUE_MAX_BLOCKERS,
  compareRanks,
  type MergeQueueEntry,
  type Ticket,
} from "@andy/contracts";
import { isUrgent } from "./urgent";

/**
 * Merge queue order (AI-851): a queued PR's ticket blockers merge before it, then urgent tickets
 * and their queued blockers (AI-1152), then board order (`Ticket.rank`, lower first), then the stored order (oldest first). PRs with no board place come
 * after the ones with one. A dependency cycle is broken by board order. Pure: the queue
 * (`merge-queue.ts`) calls it inside its compare-and-set write, so it costs no reads.
 */

/** The ticket facts a queue entry keeps for its order. */
export type QueueTicketFacts = Required<
  Pick<MergeQueueEntry, "ticketKey" | "blockedBy" | "rank" | "urgent">
>;

/** The facts of a PR's ticket (null: none), cut to the entry's caps; a value past its cap is left out. */
export function queueTicketFacts(
  ticket: (Pick<Ticket, "key" | "blockedBy" | "rank"> & Partial<Pick<Ticket, "urgent">>) | null,
): QueueTicketFacts {
  if (!ticket) return { ticketKey: null, blockedBy: [], rank: null, urgent: false };
  return {
    ticketKey: ticket.key.length <= 40 ? ticket.key : null,
    blockedBy: [...new Set(ticket.blockedBy)]
      .filter((k) => k.length >= 1 && k.length <= 100 && k !== ticket.key)
      .slice(0, MERGE_QUEUE_MAX_BLOCKERS),
    rank: ticket.rank.length >= 1 && ticket.rank.length <= 200 ? ticket.rank : null,
    urgent: isUrgent(ticket),
  };
}

interface Placed {
  e: MergeQueueEntry;
  i: number;
}

/**
 * AI-1152: the entries that merge in the urgent group: urgent ones (absent is not urgent) and,
 * through any depth, the queued blockers of one, so an urgent PR waits only on its own blockers.
 */
function urgentGroup(entries: readonly MergeQueueEntry[]): Set<MergeQueueEntry> {
  const group = new Set(entries.filter((e) => e.urgent === true));
  const todo = [...group];
  for (let e = todo.pop(); e; e = todo.pop()) {
    for (const k of e.blockedBy ?? []) {
      for (const x of entries) {
        if (k === e.ticketKey || (x.ticketKey ?? null) !== k || group.has(x)) continue;
        group.add(x);
        todo.push(x);
      }
    }
  }
  return group;
}

/**
 * Board order: the urgent group first (AI-1152), then a rank first, lower first; equal ranks, or
 * none, keep the stored order.
 */
function byBoard(urgent: Set<MergeQueueEntry>) {
  return (a: Placed, b: Placed): number => {
    const first = Number(urgent.has(b.e)) - Number(urgent.has(a.e));
    if (first !== 0) return first;
    const [ra, rb] = [a.e.rank ?? null, b.e.rank ?? null];
    if (ra !== null && rb !== null) return compareRanks(ra, rb) || a.i - b.i;
    if (ra !== null) return -1;
    if (rb !== null) return 1;
    return a.i - b.i;
  };
}

/** The entries in merge order: blockers before the PRs they block, then urgent, then board order. */
export function orderQueue<E extends MergeQueueEntry>(entries: readonly E[]): E[] {
  const left = entries.map((e, i) => ({ e, i })).sort(byBoard(urgentGroup(entries)));
  const out: E[] = [];
  const waiting = (e: E) =>
    (e.blockedBy ?? []).some(
      (k) => k !== e.ticketKey && left.some((x) => (x.e.ticketKey ?? null) === k),
    );
  while (left.length > 0) {
    const free = left.findIndex((x) => !waiting(x.e));
    // Every one left waits on another: a cycle, so the first in board order goes.
    for (const next of left.splice(free < 0 ? 0 : free, 1)) out.push(next.e);
  }
  return out;
}

/**
 * A blocker of the entry at `at` is queued ahead of it: the queue must not judge or merge it yet,
 * even when the blocker is passed over (parked on its sync, held on a red main).
 */
export function waitsOnBlocker(entries: readonly MergeQueueEntry[], at: number): boolean {
  const e = entries[at];
  const blockers = e?.blockedBy ?? [];
  if (!e || blockers.length === 0) return false;
  return entries.slice(0, at).some((x) => {
    const key = x.ticketKey ?? null;
    return key !== null && key !== e.ticketKey && blockers.includes(key);
  });
}

/**
 * The entries in merge order, for the queue's write: an entry moved back behind another restarts
 * its hold cap (`judgedSince`), so waiting behind a PR that went ahead never counts as being stuck.
 */
export function reorderQueue(entries: readonly MergeQueueEntry[]): MergeQueueEntry[] {
  const before = new Map(entries.map((e, i) => [e.number, i]));
  return orderQueue(entries).map((e, i) =>
    i > (before.get(e.number) ?? i) && e.judgedSince !== null ? { ...e, judgedSince: null } : e,
  );
}
