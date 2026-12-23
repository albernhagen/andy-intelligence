/**
 * Improve PRs (AI-1120, epic AI-938): a PR an Improve run opened in its own repo, on a branch
 * named `improve/<runId>`. The branch is the link to the run, whose `expectedSignal` names what
 * the change should move. The eval gate holds such a PR until it passes, even while evals only
 * report on other PRs, and its merge writes a change record (`ChangeRecords.merged`).
 */
export const IMPROVE_BRANCH_PREFIX = "improve/";

/** A run id as a change record id can carry it (`improve-<runId>`, at most 80 characters). */
const RUN_ID = /^[A-Za-z0-9-]{1,72}$/;

/** Whether the head branch names an Improve PR (the caller checks it isn't from a fork). */
export const isImproveBranch = (headRef: string) => headRef.startsWith(IMPROVE_BRANCH_PREFIX);

/** The Improve run an Improve PR's branch names; null when it names none a record can carry. */
export function improveRunIdOf(headRef: string): string | null {
  if (!isImproveBranch(headRef)) return null;
  const id = headRef.slice(IMPROVE_BRANCH_PREFIX.length);
  return RUN_ID.test(id) ? id : null;
}
