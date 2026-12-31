import type { CodeHostEvent, Project, WorkTracker } from "@andy/contracts";
import { projectForRepo, type OpenReviewRun } from "@andy/domain";
import { PLATFORM_REPO } from "@andy/github";
import type { Services } from "../services";
import { bounded } from "./webhook-bounded";
import { PR_COMMIT_ACTIONS } from "./webhook-task-evals";

// AI-1433 (ADR-0715): a PR's new commit starts both reviews from the default branch's workflow
// (`ReviewDispatches`), and the secrets check asks which runs are theirs. Only this repo until the
// required checks move to these reviews (AI-1434): beside the required ones they double the quota.

type ReviewStart = (project: Project, repo: string, number: number) => Promise<string>;

export interface ReviewStartDeps {
  /** A PR opened, reopened, turned ready or pushed; resolves to the log line. */
  onPullRequestForReviews?: ReviewStart;
  openReviewRun?: OpenReviewRun;
}

/** Whether a run is the one started for an open review of the repo's project. */
export function openReviewRun(
  reviews: Services["reviewDispatches"],
  tracker: Pick<WorkTracker, "listProjects">,
): OpenReviewRun | undefined {
  if (!reviews) return undefined;
  return async (repo, runId) => {
    const project = projectForRepo(await tracker.listProjects(), repo);
    return project !== null && (await reviews.isOpenRun(project.id, repo, runId));
  };
}

/** The webhook deps, when reviews can start; spread into `WebhookDeps`. */
export function reviewsOnPrs(
  reviews: Services["reviewDispatches"],
  tracker: Pick<WorkTracker, "listProjects">,
): ReviewStartDeps {
  const open = openReviewRun(reviews, tracker);
  if (!reviews || !open) return {};
  return {
    onPullRequestForReviews: (project, repo, number) =>
      reviews.pullRequestUpdated(project, repo, number),
    openReviewRun: open,
  };
}

/** A first delivery of one of those PR events, waited on for at most 3 s. Never throws. */
export async function reviewOnPrUpdate(
  start: ReviewStart | undefined,
  record: CodeHostEvent,
  project: Project,
  step: <T>(name: string, fn: () => Promise<T>) => Promise<T>,
): Promise<void> {
  if (!start || record.kind !== "pull_request" || !PR_COMMIT_ACTIONS.has(record.action)) return;
  if (record.repo.toLowerCase() !== PLATFORM_REPO.toLowerCase()) return;
  const { number } = record.pullRequest;
  const work = step("reviews from main", () => start(project, record.repo, number)).then(
    (outcome) => {
      console.log(
        JSON.stringify({
          severity: "INFO",
          message: "reviews from main",
          component: "github-webhook",
          deliveryId: record.deliveryId,
          pr: number,
          outcome,
        }),
      );
    },
  );
  await bounded("reviews from main", work, project.id);
}
