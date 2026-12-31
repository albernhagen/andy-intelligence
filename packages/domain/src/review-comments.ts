/**
 * Reading the review checks' sticky PR comments (`scripts/review-gate.mjs`) for fix runs (AI-831,
 * ADR-0293) and their deferral (AI-982, ADR-0481). Comment text is untrusted: the reviews read the
 * PR's code.
 */
/** The comment marker of each review check (`review-gate.mjs` ROLES). */
export const REVIEW_MARKERS: Record<string, string> = {
  "adversarial-review": "<!-- adversarial-review -->",
  "security-review": "<!-- security-review -->",
};

/**
 * The open findings' titles in a review comment (`review-gate.mjs`'s table: severity, then
 * title), at most `max`, for Andy's Needs-you note. Untrusted text, cut to one plain line each.
 */
export function openFindingTitles(comment: string, max = 5): string[] {
  const severities =
    /^\|\s*(blocker|should-fix|question|critical|high|medium|low|info)\s*\|([^|]*)\|/;
  const titles: string[] = [];
  for (const line of comment.split("\n")) {
    const m = severities.exec(line.trim());
    const title = m?.[2]?.replace(/[`*_<>[\]]/g, "").trim();
    if (title) titles.push(title.slice(0, 120));
    if (titles.length >= max) break;
  }
  return titles;
}

/**
 * Whether a fix run may only answer (AI-831, ADR-0293): no failed CI check, and every finding is
 * an adversarial `should-fix` or `question`. Blockers and security findings clear only by a fix.
 */
export function mayAnswer(failures: readonly FailedCheck[], reviews: readonly ReviewFindings[]) {
  return (
    failures.length === 0 &&
    reviews.length > 0 &&
    reviews.every((r) => r.name === "adversarial-review" && !/^\|\s*blocker\s*\|/m.test(r.comment))
  );
}

/**
 * Whether a review comment holds findings a fix run can act on: a verdict for this head that
 * failed, not "not reviewed" (the agent didn't run: nothing to fix) or an older head's verdict.
 */
export function reviewHasFindings(comment: string, headSha: string): boolean {
  const reviewed = /<!-- reviewed-sha: ([0-9a-f]{40}) -->/.exec(comment)?.[1];
  return (
    reviewed === headSha && /^### ❌ /m.test(comment) && !/^### ❌ .*: not reviewed/m.test(comment)
  );
}

/** One failing check and the end of its log (null: the host had none). */
export interface FailedCheck {
  name: string;
  log: string | null;
  /** AI-1484: `log` is a code scanning tool's alerts, one `path:line: message` line each. */
  alerts?: boolean;
}

/** One failed review check and its comment with the findings (AI-831). */
export interface ReviewFindings {
  name: string;
  comment: string;
}

/** " Open findings: a; b." for Andy's note, or "" when none could be read. */
export function findingsLine(reviews: readonly ReviewFindings[]): string {
  const titles = reviews.flatMap((r) => openFindingTitles(r.comment)).slice(0, 5);
  return titles.length > 0 ? ` Open findings: ${titles.join("; ")}.` : "";
}
