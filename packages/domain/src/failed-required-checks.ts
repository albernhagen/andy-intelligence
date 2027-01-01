import type { HeadCheck, Listing, RequiredCheck } from "@andy/contracts";
import { judgedScans, type HeadRefusal } from "./code-scanning";
import { REVIEW_CHECKS } from "./gate";
import { missingRequiredChecks } from "./missing-checks";

/** Conclusions a fix can do something about; a cancelled or stale check is rerun, not fixed. */
const FAILED = new Set(["failure", "timed_out"]);

/**
 * The required CI checks that failed on a head, once all of them have finished, and the review
 * checks that failed (AI-831). `settled` is false while a required CI check is missing or still
 * running, or a review check is still running: more results are coming, and one run should see
 * every failure. A review check that isn't on the head at all is left out, so a repo without
 * review workflows still gets CI fixes. A check of the right name from a reporter the branch
 * rules don't trust is ignored, as the gate does. AI-994: given `now`, an unsettled head also names
 * the required CI checks that never reported while the rest finished (`missing`). AI-1484: a code
 * scanning tool whose alerts block the merge failed, though its run passed (`judgedScans`).
 */
export function failedRequiredChecks(
  required: readonly RequiredCheck[],
  checks: Listing<HeadCheck>,
  now?: Date,
  refusal?: HeadRefusal,
): { settled: boolean; failed: HeadCheck[]; reviewFailed: HeadCheck[]; missing: string[] } {
  const judged = judgedScans(required, checks.items, refusal);
  const wanted = judged.required.filter((r) => !REVIEW_CHECKS.includes(r.name));
  const missing = missingRequiredChecks(wanted, checks, now);
  const none = { settled: false, failed: [], reviewFailed: [], missing };
  if (!checks.complete || wanted.length === 0) return none;
  const reporter = required.find((r) => r.sourceId !== null)?.sourceId ?? null;
  const from = (want: RequiredCheck) =>
    judged.checks.filter(
      (c) => c.name === want.name && (want.sourceId === null || c.sourceId === want.sourceId),
    );
  const failed: HeadCheck[] = [];
  for (const want of wanted) {
    const found = from(want);
    if (found.length === 0 || found.some((c) => c.status !== "completed")) return none;
    const bad = found.find((c) => FAILED.has(c.conclusion ?? ""));
    if (bad) failed.push(bad);
  }
  const reviewFailed: HeadCheck[] = [];
  for (const name of REVIEW_CHECKS) {
    const sourceId = required.find((r) => r.name === name)?.sourceId ?? reporter;
    const found = from({ name, sourceId });
    if (found.some((c) => c.status !== "completed")) return none;
    const bad = found.find((c) => FAILED.has(c.conclusion ?? ""));
    if (bad) reviewFailed.push(bad);
  }
  return { settled: true, failed, reviewFailed, missing: [] };
}

/**
 * AI-1226: how long a session PR's failed checks stay red on one head before a fix task starts,
 * so the thread working on it has room to fix them itself.
 */
export const SESSION_FIX_AFTER_MS = 2 * 60 * 60_000;

/**
 * AI-1226: whether every failed check finished at least `SESSION_FIX_AFTER_MS` before `now`.
 * False when none did or a finish time is unknown: a preview failure alone has none.
 */
export function redSince(failed: readonly HeadCheck[], now: Date): boolean {
  return (
    failed.length > 0 &&
    failed.every((c) => {
      const at = Date.parse(c.completedAt ?? "");
      return !Number.isNaN(at) && now.getTime() - at >= SESSION_FIX_AFTER_MS;
    })
  );
}
