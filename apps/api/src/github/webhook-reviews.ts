import type { CodeHostEvent, Project, PullRequestEvent, WorkTracker } from "@andy/contracts";
import { projectForRepo, type OpenReviewRun, type WorkflowChecks } from "@andy/domain";
import { PLATFORM_REPO } from "@andy/github";
import type { Services } from "../services";
import { workflowChecks } from "../workflow-checks";
import { bounded } from "./webhook-bounded";
import { errorText, log, type Step } from "./webhook-deps";
import { PR_COMMIT_ACTIONS } from "./webhook-task-evals";

// AI-1433 (ADR-0715): a PR's new commit starts both reviews from the default branch's workflow
// (`ReviewDispatches`) when the PR's own reviews get no token, and the secrets check asks which
// runs are theirs. Only this repo: managed repos don't have the workflow yet.

type ReviewStart = (project: Project, repo: string, number: number) => Promise<string>;
type OnPrChange = (project: Project, event: PullRequestEvent) => Promise<string | null>;

export interface ReviewStartDeps {
  /** A PR opened, reopened, turned ready or pushed; resolves to the log line. */
  onPullRequestForReviews?: ReviewStart;
  /** AI-1519: a label or a push that may change what passes those reviews' checks. */
  onReviewOverride?: OnPrChange;
  /** AI-1519: a PR's title or description was edited. */
  onPullRequestEdited?: OnPrChange;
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
    onReviewOverride: (project, event) => reviews.overrides.pullRequestChanged(project, event),
    onPullRequestEdited: (project, event) => reviews.descriptionEdited(project, event),
    openReviewRun: open,
    workflowChecks: workflowChecks(reviews),
  };
}

/** The PR event when it is of this repo, the only one reviewed from the default branch. */
function platformPr(record: CodeHostEvent): PullRequestEvent | null {
  if (record.kind !== "pull_request") return null;
  return record.repo.toLowerCase() === PLATFORM_REPO.toLowerCase() ? record : null;
}

function logOutcome(message: string, event: PullRequestEvent, outcome: string | null): void {
  if (outcome === null) return;
  log("INFO", message, { deliveryId: event.deliveryId, pr: event.pullRequest.number, outcome });
}

/** A first delivery of one of those PR events, waited on for at most 3 s. Never throws. */
export async function reviewOnPrUpdate(
  start: ReviewStart | undefined,
  record: CodeHostEvent,
  project: Project,
  step: Step,
): Promise<void> {
  const event = platformPr(record);
  if (!start || !event || !PR_COMMIT_ACTIONS.has(event.action)) return;
  const { number } = event.pullRequest;
  const work = step("reviews from main", () => start(project, event.repo, number)).then((outcome) =>
    logOutcome("reviews from main", event, outcome),
  );
  await bounded("reviews from main", work, project.id);
}

/**
 * AI-1519: a first delivery of a label or a push. Runs before the gate and the merge queue see the
 * same event and is waited on to the end, so a check the label passed is back first. A failed one is
 * tried once more, since a lost removal would leave the acceptance on. Never throws.
 */
export async function reviewOverrideOnPr(
  onChange: OnPrChange | undefined,
  record: CodeHostEvent,
  project: Project,
  step: Step,
): Promise<void> {
  const event = platformPr(record);
  if (!onChange || !event) return;
  try {
    const change = () => onChange(project, event);
    const outcome = await step("review labels", () => change().catch(change));
    logOutcome("review labels", event, outcome);
  } catch (err) {
    log("ERROR", "review labels failed", { deliveryId: event.deliveryId, error: errorText(err) });
  }
}

/** AI-1519: a first delivery of an edit, waited on for at most 3 s. Never throws. */
export async function reviewOnPrEdit(
  onEdit: OnPrChange | undefined,
  record: CodeHostEvent,
  project: Project,
  step: Step,
): Promise<void> {
  const event = platformPr(record);
  if (!onEdit || event?.action !== "edited") return;
  const work = step("review after an edit", () => onEdit(project, event)).then((outcome) =>
    logOutcome("review after an edit", event, outcome),
  );
  await bounded("review after an edit", work, project.id);
}
