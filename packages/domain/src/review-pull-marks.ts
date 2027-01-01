import {
  PULLS_FROM_MAIN_MAX,
  type ChangedFile,
  type Listing,
  type ReviewDispatchState,
} from "@andy/contracts";
import { runGateProtected } from "./run-gate";

/**
 * Which PRs are reviewed from the default branch (AI-1518, ADR-0762). A PR seen once changing a
 * file the review jobs run stays marked: its own workflow ran with the change, so what that
 * workflow wrote, or still writes, never counts as a review, also after the PR drops the change.
 */
type Pull = { repo: string; pullNumber: number };

export const samePull = (a: Pull, b: Pull) =>
  a.pullNumber === b.pullNumber && a.repo.toLowerCase() === b.repo.toLowerCase();

/** Marked, or with a review started here (records from before the mark). */
export const pullFromMain = (state: ReviewDispatchState | null, pull: Pull): boolean =>
  (state?.pullsFromMain ?? []).some((p) => samePull(p, pull)) ||
  (state?.dispatches ?? []).some((d) => samePull(d, pull));

export function markPull(state: ReviewDispatchState | null, pull: Pull): ReviewDispatchState {
  const pulls = state?.pullsFromMain ?? [];
  return {
    ...state,
    dispatches: state?.dispatches ?? [],
    pullsFromMain: pulls.some((p) => samePull(p, pull))
      ? pulls
      : [...pulls, pull].slice(-PULLS_FROM_MAIN_MAX),
  };
}

/** Whether the files include one the review jobs run. A file list cut short counts as one. */
export function changesReviewFile(files: Listing<ChangedFile>): boolean {
  const paths = files.items.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
  return !files.complete || runGateProtected(paths).length > 0;
}
