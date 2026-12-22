/**
 * AI-1056: a manual update's build that finds the change already present says so at the start of
 * its summary; Autopilot then moves the ticket to Done (`autopilot-task-choice.ts`). A leaf
 * module, so the build prompt and the catch-up ticket text can use it without an import cycle.
 */

/**
 * How a build's summary starts when it found the change already present (the build
 * prompt asks for it, `ALREADY_PRESENT_LINE`). Matched on the summary's first words, any case.
 */
export const ALREADY_PRESENT_PREFIX = "Already present:";

/** Characters of the build's reason a move to Done quotes. */
export const ALREADY_PRESENT_REASON_MAX = 300;

/** The build prompt's line asking a manual update's build to say the change is already present. */
export const ALREADY_PRESENT_LINE = `If the ticket is a manual update (its title starts with "Manual update:") and the repo already has the change, change nothing and start your summary with "${ALREADY_PRESENT_PREFIX}" and the evidence (the files that already do it), so the ticket closes as Done.`;

/**
 * The reason after `ALREADY_PRESENT_PREFIX` at the start of a build's summary (markdown emphasis
 * or a heading mark before it allowed), as one line of at most `ALREADY_PRESENT_REASON_MAX`
 * characters; null when the summary doesn't start with it or gives no reason.
 */
export function alreadyPresentReason(summary: string | null | undefined): string | null {
  const match = /^[\s#>*_]*already present[*_]*\s*:[*_]*([\s\S]*)$/i.exec(summary ?? "");
  const reason = match?.[1]?.replace(/\s+/g, " ").trim() ?? "";
  if (!reason) return null;
  return reason.length > ALREADY_PRESENT_REASON_MAX
    ? `${reason.slice(0, ALREADY_PRESENT_REASON_MAX - 1)}…`
    : reason;
}
