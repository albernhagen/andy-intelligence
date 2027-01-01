/**
 * Improve PRs (AI-1120, epic AI-938): a PR an Improve run opened in its own repo. The executor
 * opens one per fix on `improve/<runId>/<fix>` (AI-1189, ADR-0535), `<fix>` being the fix's place
 * in the task's result, 1 to 3; `improve/<runId>` alone is the one-PR form AI-1120 first named.
 * The branch is the link to the run and its fix, whose expected signal names what the change
 * should move. The eval gate holds such a PR until it passes, even while evals only report on
 * other PRs, and its merge writes a change record (`ChangeRecords.merged`).
 */
export const IMPROVE_BRANCH_PREFIX = "improve/";

/**
 * AI-1575 (ADR-0792): whether the branch is a run's catch-up of the agent rules files
 * (`improve/<runId>/agent-files`). It is no fix, so its merge writes no change record.
 */
export const isAgentFilesBranch = (headRef: string) =>
  isImproveBranch(headRef) && headRef.split("/")[2] === "agent-files";

/** A run id as a change record id can carry it (`improve-<runId>-<fix>`, at most 80 characters). */
const RUN_ID = /^[A-Za-z0-9-]{1,70}$/;
const FIX = /^[1-3]$/;

/** Whether the head branch names an Improve PR (the caller checks it isn't from a fork). */
export const isImproveBranch = (headRef: string) => headRef.startsWith(IMPROVE_BRANCH_PREFIX);

/**
 * The Improve run and fix an Improve PR's branch names; `fix` is null for the one-PR form. Null
 * when it names none a record can carry.
 */
export function improveBranchOf(headRef: string): { runId: string; fix: number | null } | null {
  if (!isImproveBranch(headRef)) return null;
  const [runId, fix, ...rest] = headRef.slice(IMPROVE_BRANCH_PREFIX.length).split("/");
  if (!runId || !RUN_ID.test(runId) || rest.length > 0) return null;
  if (fix === undefined) return { runId, fix: null };
  return FIX.test(fix) ? { runId, fix: Number(fix) } : null;
}
