import type { CodeHostEvent, Project, WorkTracker } from "@andy/contracts";
import {
  projectForRepo,
  type OpenReviewRun,
  type ReviewDispatches,
  type WorkflowChecks,
} from "@andy/domain";
import type { Services } from "../services";
import { workflowChecks } from "../workflow-checks";
import { bounded } from "./webhook-bounded";
import { PR_COMMIT_ACTIONS } from "./webhook-task-evals";

// AI-1433 (ADR-0715): a PR's new commit starts both reviews from the default branch's workflow
// (`ReviewDispatches`) when the PR's own reviews get no token, and the secrets check asks which
// runs are theirs. Every enabled project's repos (AI-1521, ADR-0773).

type ReviewStart = (project: Project, repo: string, number: number) => Promise<string>;

export interface ReviewStartDeps {
  /** A PR opened, reopened, turned ready or pushed; resolves to the log line. */
  onPullRequestForReviews?: ReviewStart;
  openReviewRun?: OpenReviewRun;
  /** AI-1434: what the merge check judges a PR's workflow edits with. */
  workflowChecks?: WorkflowChecks | null;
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

/**
 * Ends and restarts lost reviews, each enabled project by itself, so one that fails is logged and
 * the others still get their pass. Throws only when the projects can't be read.
 */
export async function sweepReviews(
  reviews: Pick<ReviewDispatches, "sweep">,
  tracker: Pick<WorkTracker, "listProjects">,
): Promise<void> {
  const projects = (await tracker.listProjects()).filter((p) => p.enabled);
  await Promise.all(
    projects.map(async ({ id: projectId }) => {
      try {
        await reviews.sweep(projectId);
      } catch (err) {
        console.log(
          JSON.stringify({
            severity: "ERROR",
            message: "lost review sweep failed",
            component: "review-dispatch",
            projectId,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
          }),
        );
      }
    }),
  );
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
    workflowChecks: workflowChecks(reviews),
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
  if (!project.enabled) return;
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
