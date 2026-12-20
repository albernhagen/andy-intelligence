import type { NeedsYouCause, TicketEvent } from "@andy/contracts";

/**
 * The timeline marks of a fresh build (AI-866), with no other domain imports so the fix runs,
 * the PR handler, the build prompt and the Needs-you advice can all read them.
 */

/** The Needs-you box's button on a `fix_cap` flag: closes the PR, builds fresh. */
export const FRESH_BUILD_LABEL = "Close the PR and build fresh";

/** The `fix_cap` flag's action (its `CAUSE_RULES` entry). */
export const FRESH_BUILD_ACTION = { kind: "fresh_build", label: FRESH_BUILD_LABEL } as const;

/**
 * The words a second `fix_cap` note starts with: the ticket already had its fresh build, so the
 * box offers the PR instead of the button. Matched in stored notes: keep the words.
 */
export const FRESH_BUILD_SPENT = "This ticket already had its one fresh build from main.";

/** Whether a stored `fix_cap` note says the ticket's fresh build is spent. */
export function freshBuildSpentNote(note: string): boolean {
  return /\balready had its one fresh build from main\b/.test(note);
}

/** Starts the system comment a fresh build leaves; also its once-per-ticket mark. */
export const FRESH_BUILD_PREFIX = "**Fresh build from main**";
/** Characters of one failed check's log end the comment keeps (3 checks at most). */
export const FRESH_BUILD_LOG_CHARS = 3_000;
/** Characters of the comment a build prompt carries. */
export const FRESH_BUILD_CONTEXT_MAX = 12_000;
/**
 * Starts the system comment that takes a mark back: its PR wasn't closed (refused, or the close
 * failed), so the fresh build didn't happen and stays unspent.
 */
export const FRESH_BUILD_WITHDRAWN = "**Fresh build withdrawn**";

const systemComment = (e: TicketEvent, prefix: string) =>
  e.kind === "comment" && e.actor === "system" && (e.body ?? "").startsWith(prefix);
const isFreshComment = (e: TicketEvent) => systemComment(e, FRESH_BUILD_PREFIX);
const markedPr = (body: string) => /PR #(\d+)'s\b/.exec(body)?.[1] ?? null;

/** The withdrawal comment for PR `number`'s mark. */
export function freshBuildWithdrawnComment(number: number): string {
  return `${FRESH_BUILD_WITHDRAWN} for PR #${number}'s: the PR wasn't closed, so no fresh build started and the ticket keeps its one fresh build.`;
}

/** The marks that weren't withdrawn later, in timeline order. */
function liveMarks(events: readonly TicketEvent[]): TicketEvent[] {
  const live: TicketEvent[] = [];
  for (const e of events) {
    if (isFreshComment(e)) live.push(e);
    else if (systemComment(e, FRESH_BUILD_WITHDRAWN)) {
      const pr = markedPr(e.body ?? "");
      const at = live.findLastIndex((m) => markedPr(m.body ?? "") === pr);
      if (at >= 0) live.splice(at, 1);
    }
  }
  return live;
}

/**
 * The mark of a press that stopped part-way (AI-866): the last live mark names PR `number`, no
 * PR opened after it, and the `fix_cap` flag raised at `flaggedAt` is older than the mark (a
 * flag raised after it is a new one). Null otherwise.
 */
export function unfinishedFreshBuild(
  events: readonly TicketEvent[],
  number: number,
  flaggedAt: string,
): TicketEvent | null {
  const mark = liveMarks(events).at(-1);
  if (!mark || markedPr(mark.body ?? "") !== String(number)) return null;
  if (freshBuildContext(events) === null) return null;
  return Date.parse(flaggedAt) <= Date.parse(mark.createdAt) ? mark : null;
}

/** Whether the ticket already had its one fresh build. */
export function freshBuildUsed(events: readonly TicketEvent[]): boolean {
  return liveMarks(events).length > 0;
}

/**
 * Whether PR `number` was closed by a fresh build (its close isn't rework, AI-866). The mark is
 * written before the close, so the close's webhook always finds it.
 */
export function closedForFreshBuild(events: readonly TicketEvent[], number: number): boolean {
  return liveMarks(events).some((e) => markedPr(e.body ?? "") === String(number));
}

/**
 * The fresh build's context for the next build prompt: its comment, while no PR opened after it
 * (the fresh build's own PR ends it). Null otherwise. The log ends are untrusted text.
 */
export function freshBuildContext(events: readonly TicketEvent[]): string | null {
  const mark = liveMarks(events).at(-1);
  if (!mark) return null;
  const at = events.indexOf(mark);
  const opened = events
    .slice(at + 1)
    .some((e) => e.kind === "pr_linked" && (e.data as { state?: string }).state === "open");
  return opened ? null : (events[at]?.body ?? "").slice(0, FRESH_BUILD_CONTEXT_MAX);
}

/** A second `fix_cap`'s next step (AI-866): the fresh build is spent, so the PR is Andy's. */
export const FIX_CAP_SPENT_STEP =
  "This ticket already had its one fresh build from main, and its PR's fix tasks ran out again: fix the PR's branch by hand, or close the PR. For review findings you judge not real, add the review's override label with your reason.";

/** A `fix_cap` flag whose fresh build is spent (AI-866). */
export const spentFixCap = (cause: NeedsYouCause | null, note: string) =>
  cause === "fix_cap" && freshBuildSpentNote(note);
