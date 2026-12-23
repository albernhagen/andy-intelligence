import type { Ticket } from "@andy/contracts";

/**
 * The board's shown order for Up next and Ready (AI-1150, ADR-0519): urgent tickets first, each
 * part in the order given. A view only: it writes no rank and leaves the dispatcher's order alone.
 * A ticket stored before the mark reads as not urgent (the schema's default).
 */
export function urgentFirst<T extends Pick<Ticket, "urgent">>(tickets: readonly T[]): T[] {
  return [...tickets.filter((t) => t.urgent), ...tickets.filter((t) => !t.urgent)];
}

/**
 * Whether a drag from one card onto another crosses the urgent line in a column sorted by
 * `urgentFirst`: the drop could not land where it was dropped, so the board refuses it. Clear or
 * set the mark instead.
 */
export function crossesUrgentLine(
  dragged: Pick<Ticket, "urgent">,
  over: Pick<Ticket, "urgent">,
): boolean {
  return dragged.urgent !== over.urgent;
}
