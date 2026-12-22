import type { Size, Ticket } from "@andy/contracts";

/**
 * The project's largest auto-build size (AI-725, ADR-0249): auto-build passes over a Ready ticket
 * above it or with no size, so a trial can start with small tickets only. Andy's own start is
 * never held by it; null holds nothing. AI-1015: it is the size part of the project's Tolerance,
 * which new projects start at M.
 */
export type SizeHold = "too_big" | "no_size";

const ORDER: Record<Size, number> = { S: 0, M: 1, L: 2 };

/** What the limit takes, in words: "S only", "S and M", "S, M and L". */
const TAKES: Record<Size, string> = { S: "size S only", M: "sizes S and M", L: "sizes S, M and L" };

/** Why auto-build passes over the ticket for its size, or null when the size doesn't hold it. */
export function autoBuildSizeHold(
  ticket: Pick<Ticket, "size">,
  maxSize: Size | null | undefined,
): SizeHold | null {
  if (!maxSize) return null;
  if (ticket.size === null) return "no_size";
  return ORDER[ticket.size] > ORDER[maxSize] ? "too_big" : null;
}

/** The hold in plain words, lower case first, for the status line and the next-up dry run. */
export function sizeHoldText(
  ticket: Pick<Ticket, "size">,
  maxSize: Size | null | undefined,
): string | null {
  const hold = autoBuildSizeHold(ticket, maxSize);
  if (!hold || !maxSize) return null;
  return hold === "no_size"
    ? `auto-build skips it: it has no size and auto-build takes ${TAKES[maxSize]}; size it or start it by hand`
    : `auto-build skips it: size ${ticket.size} is above what auto-build takes (${TAKES[maxSize]}); start it by hand`;
}
