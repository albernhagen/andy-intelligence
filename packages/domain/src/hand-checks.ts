import type { Ticket } from "@andy/contracts";

/**
 * Hand checks (AI-1511): steps a build left that only Andy can do and that only try something that
 * already works ("open the page on a real iPhone"). The inbox folds a project's hand checks into
 * one row, "N things to try" (`inboxCards`), so chores don't push decisions down. A step something
 * can't work without (a secret, a grant, an approval) is never one: the build marks each step
 * (`HandOff.check`), and an unmarked step, or one filed before AI-1511, keeps its own row.
 */

/** In a hand check's ticket body: what the inbox looks for, as `HELD_LINE` is for a held step. */
export const CHECK_LINE =
  "**To try:** nothing waits for this step. Needs you lists it with this project's other things to try.";

/** Whether a ticket is flagged "A step for you" (`todo`) for a hand check a build left. */
export function isHandCheck(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason" | "body"> | undefined,
): boolean {
  const reason = ticket?.needsYouReason;
  return (
    ticket?.needsAttention === true &&
    reason?.kind === "system" &&
    reason.cause === "todo" &&
    typeof ticket.body === "string" &&
    ticket.body.includes(CHECK_LINE)
  );
}

/** A project's hand checks in one inbox row: two or more tickets, in inbox order. */
export interface InboxHandChecks {
  /** The row's title: "5 things to try". */
  title: string;
  /** What the inbox and the daily digest say under the title. */
  line: string;
  tickets: Ticket[];
}

export const handChecksOf = (tickets: Ticket[]): InboxHandChecks => ({
  title: `${tickets.length} things to try`,
  line: "Steps builds left for you to try. No other ticket waits for them.",
  tickets,
});
