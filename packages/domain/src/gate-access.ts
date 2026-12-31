import type { ChangedFile, CodeHost, PullRequest } from "@andy/contracts";
import { globToRegExp } from "./gate-glob";
import { ACCESS_PATHS } from "./merge-paths";
import { REVIEW_MARKERS } from "./review-comments";
import { runGateProtected } from "./run-gate";

/**
 * Whether a PR that changes a file which grants access (`ACCESS_PATHS`) needs Andy (AI-1506,
 * ADR-0748). The security review answers one question about every PR: does it give anyone or
 * anything more access than before? Only a "yes" waits for him, with the review's own sentence
 * saying why.
 *
 * Fail closed: no answer for exactly this commit (no review yet, an older review format, a comment
 * that couldn't be read) waits too, and the note says so.
 */

const SECURITY_MARKER = REVIEW_MARKERS["security-review"] ?? "";
/** GitHub's longest comment: the answer is near the top, so the whole body is read. */
const COMMENT_MAX = 65_536;
/** The sentence is shown on a board card (`PrWait.text`), so it is cut to fit. */
const MAX_WHY = 200;

const ACCESS = ACCESS_PATHS.map(globToRegExp);
export const isAccessPath = (path: string) => ACCESS.some((re) => re.test(path));

const pathsOf = (files: readonly ChangedFile[]) =>
  files.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));

/** Changed paths that grant access; a rename counts under both names. */
export const accessFiles = (files: readonly ChangedFile[]): string[] => [
  ...new Set(pathsOf(files).filter(isAccessPath)),
];

export interface AccessVerdict {
  /** The security review of this commit says nobody gets more access. */
  cleared: boolean;
  /** Why it isn't cleared, as one sentence without its full stop; null when it is. */
  note: string | null;
}

/** Nothing said about this commit: what a missing fact counts as. */
export const ACCESS_UNKNOWN: AccessVerdict = {
  cleared: false,
  note: "the security review hasn't said whether this commit widens access",
};
const CLEARED: AccessVerdict = { cleared: true, note: null };

/** The changed access files that hold the PR, and why; no verdict holds them all. */
export function accessHold(
  files: readonly ChangedFile[],
  access: AccessVerdict = ACCESS_UNKNOWN,
): { held: string[]; why: string[] } {
  const held = access.cleared ? [] : accessFiles(files);
  return { held, why: held.length > 0 && access.note ? [access.note] : [] };
}

/**
 * The review's answer for `headSha`: null when the text is another commit's or has none.
 * `review-gate.mjs` writes it as a hidden line in the block of markers at the very top, above any
 * text an agent or the PR's author wrote; nothing below that block is read.
 */
export function reviewedAccess(
  review: string,
  headSha: string,
): { wider: boolean; why: string } | null {
  const lines = review.split("\n");
  if (lines[0] !== SECURITY_MARKER) return null;
  if (lines[1] !== `<!-- reviewed-sha: ${headSha} -->`) return null;
  for (const line of lines.slice(2)) {
    if (!/^<!-- [^<>]+ -->$/.test(line)) return null;
    if (line === "<!-- access: same -->") return { wider: false, why: "" };
    const why = /^<!-- access-wider: ([^<>]+) -->$/.exec(line)?.[1];
    if (why) return { wider: true, why };
  }
  return null;
}

/**
 * The security review started from the default branch, from the control plane's own record
 * (`ReviewDispatches.reviewOn`); null when this commit has none.
 */
export type SecurityReviewFromMain = (
  projectId: string,
  repo: string,
  pr: Pick<PullRequest, "number" | "headSha">,
) => Promise<string | null>;

/** Judges the PR's access files. Reads nothing when it changes none. */
export async function judgeAccess(
  host: Pick<CodeHost, "reviewComment">,
  fromMain: SecurityReviewFromMain | null,
  head: {
    projectId: string;
    repo: string;
    pr: Pick<PullRequest, "number" | "headSha">;
    files: readonly ChangedFile[];
  },
): Promise<AccessVerdict> {
  const { projectId, repo, pr, files } = head;
  if (accessFiles(files).length === 0) return CLEARED;
  let review: string | null;
  try {
    // A PR that changes the review code or a workflow could write its own comment: only the
    // record of the review started from the default branch counts for it (ADR-0715).
    review =
      runGateProtected(pathsOf(files)).length > 0
        ? ((await fromMain?.(projectId, repo, pr)) ?? null)
        : await host.reviewComment(repo, pr.number, SECURITY_MARKER, COMMENT_MAX);
  } catch {
    review = null;
  }
  const said = review === null ? null : reviewedAccess(review, pr.headSha);
  if (!said) return ACCESS_UNKNOWN;
  if (!said.wider) return CLEARED;
  const why = said.why.length > MAX_WHY ? `${said.why.slice(0, MAX_WHY)}…` : said.why;
  return { cleared: false, note: `it widens access: ${why.replace(/\.+$/, "")}` };
}
