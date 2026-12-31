import {
  PLAN_APPROVAL_ENVIRONMENT,
  type GateReason,
  type HeadCheck,
  type Listing,
  type RequiredCheck,
} from "@andy/contracts";

/**
 * AI-994: a required check that never reports on a PR head. Branch rules can name a check no
 * workflow produces any more, or a workflow can skip the PR by a path filter; GitHub then waits
 * for it forever (MEDI's PR #123 and #144 sat for days). Once every check that did report on the
 * head has finished, and a required one still has no run `MISSING_CHECK_AFTER_MS` later, it is
 * missing: the merge check names it and the fix sweep tells Andy, instead of a silent wait.
 */

/** How long after the head's last other check finished a required check counts as missing. */
export const MISSING_CHECK_AFTER_MS = 30 * 60_000;

/**
 * The names of `wanted` checks (required CI checks, review checks left out by the caller) with no
 * run from their reporter on the head, once every check on the head has completed and the newest
 * finished at least `MISSING_CHECK_AFTER_MS` before `now`. Empty while anything still runs, the
 * listing is incomplete, nothing reported at all, or a finish time can't be read: missing
 * information never names a check missing, and nor does a caller with no clock (`now` absent).
 */
export function missingRequiredChecks(
  wanted: readonly RequiredCheck[],
  checks: Listing<HeadCheck>,
  now?: Date,
): string[] {
  // AI-1451: an infra PR's plan may wait for Andy for days; that says nothing about other checks.
  const reported = checks.items.filter((c) => c.name !== PLAN_APPROVAL_ENVIRONMENT);
  if (!now || !checks.complete || reported.length === 0) return [];
  const missing = wanted.filter(
    (want) =>
      !checks.items.some(
        (c) => c.name === want.name && (want.sourceId === null || c.sourceId === want.sourceId),
      ),
  );
  if (missing.length === 0) return [];
  if (reported.some((c) => c.status !== "completed")) return [];
  const finished = reported.map((c) => Date.parse(c.completedAt ?? ""));
  if (finished.some(Number.isNaN)) return [];
  if (now.getTime() - Math.max(...finished) < MISSING_CHECK_AFTER_MS) return [];
  return [...new Set(missing.map((m) => m.name))];
}

/** The merge check's reason for missing checks: `required_check_missing`, or none. */
export function missingReason(missing: readonly string[]): GateReason[] {
  return missing.length > 0 ? ["required_check_missing"] : [];
}

/**
 * AI-1124: the branch rules' code scanning tools (`RequiredCheck.codeScanning`) block a merge on
 * their results, which reach the head as a check run named after the tool. One counts like any
 * required check, but only once a run of its name is on the head: running holds the PR, failed
 * fails it, passed passes it. With no run it holds nothing, so a repo that has the rule but never
 * uploads that tool's results isn't stalled, and is never named missing.
 */
export function judgedRequired(
  required: readonly RequiredCheck[],
  checks: readonly { name: string }[],
): RequiredCheck[] {
  return required.filter((r) => !r.codeScanning || checks.some((c) => c.name === r.name));
}

/**
 * The required checks without the code scanning tools: the default branch's own state reads only
 * these. The code scanning rule gates merges into the branch, not the branch's own pushes.
 */
export function statusChecksOnly(required: readonly RequiredCheck[]): RequiredCheck[] {
  return required.filter((r) => !r.codeScanning);
}
