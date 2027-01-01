import {
  PULLS_FROM_MAIN_MAX,
  type ChangedFile,
  type CodeHost,
  type Listing,
  type ReviewDispatchState,
} from "@andy/contracts";
import { REVIEW_DISPATCH_WORKFLOW, runGateProtected } from "./run-gate";

/** The branch whose review workflow the control plane starts and answers. */
const REVIEW_BRANCH = "main";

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

/**
 * AI-1521 (ADR-0773): whether the repo's reviews can start: it is public, and its `main` has the
 * review workflow. `main` by name, since the run's token is checked against that branch.
 */
export async function startsReviews(
  codeHost: Pick<CodeHost, "getRepo" | "readFile">,
  name: string,
): Promise<boolean> {
  const path = `.github/workflows/${REVIEW_DISPATCH_WORKFLOW}`;
  const [repo, workflow] = await Promise.all([
    codeHost.getRepo(name),
    codeHost.readFile(name, path, REVIEW_BRANCH),
  ]);
  return repo?.private === false && repo.defaultBranch === REVIEW_BRANCH && workflow !== null;
}

/**
 * Whether the default branch's workflow reviews the PR: it changes a review file, and the repo has
 * that workflow. Without one (AI-1521) the PR's own workflows are all there is, and it waits for
 * Andy because of the files it changes.
 */
export const needsReviewFromMain = async (
  codeHost: Pick<CodeHost, "listChangedFiles" | "getRepo" | "readFile">,
  repo: string,
  number: number,
  read?: Listing<ChangedFile>,
): Promise<boolean> =>
  (await changesReviewFile(codeHost, repo, number, read)) && (await startsReviews(codeHost, repo));

/**
 * AI-1434 (ADR-0745): whether the PR now changes a file the review jobs run
 * (`SECRETS_CHECK_PATHS`), so its own reviews get no token. A file list cut short counts as one.
 * `read`: its files, when the caller has them.
 */
export async function changesReviewFile(
  codeHost: Pick<CodeHost, "listChangedFiles">,
  repo: string,
  number: number,
  read?: Listing<ChangedFile>,
): Promise<boolean> {
  const files = read ?? (await codeHost.listChangedFiles(repo, number));
  const paths = files.items.flatMap((f) => (f.previousPath ? [f.path, f.previousPath] : [f.path]));
  return !files.complete || runGateProtected(paths).length > 0;
}
