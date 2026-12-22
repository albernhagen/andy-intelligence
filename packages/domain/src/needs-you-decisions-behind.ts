import type { Ticket } from "@andy/contracts";

/*
 * What waits behind each flagged ticket (AI-1051), read by `TicketService.needsYou` from every
 * ticket's `blockedBy` and ranked by `needsYouDecisions`. Its own module, with no domain imports,
 * so the ticket service reads it without pulling in the inbox's Do all code.
 */

/** Tickets one flagged ticket holds up, per ticket the API returns at most (ADR-0191). */
export const WAITING_BEHIND_MAX = 50;

/** One open ticket waiting behind a flagged one: its `blockedBy` names it. */
export interface WaitingTicket {
  ticketId: string;
  projectId: string;
}

/** Per flagged ticket id, the open tickets whose `blockedBy` names it (none: absent). */
export type WaitingBehind = Record<string, WaitingTicket[]>;

const closed = (t: Pick<Ticket, "stage" | "archived">) =>
  t.archived || t.stage === "done" || t.stage === "cancelled";

/**
 * The open tickets each flagged ticket holds up, from every ticket's `blockedBy` (ticket keys,
 * any project; direct only: the ticket a decision would unblock next). Keyed by the flagged
 * ticket's id; at most `WAITING_BEHIND_MAX` each.
 */
export function waitingBehind(
  tickets: readonly Pick<Ticket, "id" | "projectId" | "blockedBy" | "stage" | "archived">[],
  flagged: readonly Pick<Ticket, "id" | "key">[],
): WaitingBehind {
  const idOfKey = new Map(flagged.map((t) => [t.key, t.id]));
  const out: WaitingBehind = {};
  for (const t of tickets) {
    if (closed(t)) continue;
    for (const key of new Set(t.blockedBy)) {
      const blocker = idOfKey.get(key);
      if (blocker === undefined || blocker === t.id) continue;
      const list = (out[blocker] ??= []);
      if (list.length < WAITING_BEHIND_MAX) list.push({ ticketId: t.id, projectId: t.projectId });
    }
  }
  return out;
}
