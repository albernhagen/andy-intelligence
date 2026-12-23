import type { Ticket } from "@andy/contracts";

/** Whether Andy marked the ticket Urgent (AI-1151); false on older documents without the field. */
export const isUrgent = (t: Partial<Pick<Ticket, "urgent">>): boolean => t.urgent === true;

/**
 * AI-1151: the dispatchers' order inside one project. Urgent tickets come first; each group keeps
 * the order it had (Up next rank, board rank, oldest queued start). A view only: it writes no
 * rank. `ticketOf` reads the ticket out of a wrapper (a queued start, a PR's build run).
 */
export function urgentFirst<T>(
  items: readonly T[],
  ticketOf: (item: T) => Partial<Pick<Ticket, "urgent">>,
): T[] {
  const urgent = (item: T) => isUrgent(ticketOf(item));
  return [...items.filter(urgent), ...items.filter((item) => !urgent(item))];
}
