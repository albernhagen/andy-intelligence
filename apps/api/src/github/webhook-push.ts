import type { CodeHostEvent, Project } from "@andy/contracts";
import { BASELINE_SOURCE } from "./registration";
import { bounded } from "./webhook-bounded";
import { errorText, log, type WebhookDeps } from "./webhook-deps";

// Split from webhooks.ts (AI-1399): the default branch moving (a push to it, or a PR merged into it).

/** A push to the default branch, or a PR merged into it: the same move. */
export function movesDefaultBranch(record: CodeHostEvent): boolean {
  return (
    (record.kind === "push" && record.push.defaultBranch) ||
    (record.kind === "pull_request" &&
      record.action === "closed" &&
      record.pullRequest.state === "merged" &&
      record.pullRequest.intoDefaultBranch)
  );
}

/** Whether the delivery's repo is the baseline source (the platform's own repo). */
export function isBaselineSource(record: CodeHostEvent): boolean {
  return record.repo.toLowerCase() === BASELINE_SOURCE.toLowerCase();
}

/**
 * Main moved: a push to the default branch, or a PR merged into it (the same move, and the only
 * one an App without the push event sees). Runs on redeliveries too: the tick is idempotent,
 * so a failed one (answered 500, logged) can be redelivered from GitHub; any later tick (a run
 * ending) also catches up, because each tick derives the stale PRs from the host again.
 */
export async function syncOnMove(
  deps: Pick<WebhookDeps, "onDefaultBranchMoved">,
  record: CodeHostEvent,
  project: Project,
): Promise<boolean> {
  if (!movesDefaultBranch(record) || !deps.onDefaultBranchMoved) return true;
  log("INFO", "default branch moved: syncing open agent PRs", {
    deliveryId: record.deliveryId,
    projectId: project.id,
  });
  return deps.onDefaultBranchMoved(project.id, record.repo);
}

/** AI-583: a merged weekly security review PR is recorded; on a redelivery too, so a failed read is retried. */
export async function recordSystemReview(
  deps: Pick<WebhookDeps, "systemReviews" | "codeHost">,
  record: CodeHostEvent,
  project: Project,
): Promise<void> {
  if (!deps.systemReviews || !movesDefaultBranch(record)) return;
  await bounded(
    "system review record",
    deps.systemReviews.recordSecurityReviewMerge(record, deps.codeHost),
    project.id,
  );
}

/**
 * ADR-0202: a move of the baseline source's default branch opens update PRs in managed repos.
 * Runs last (after the settings rollout), on a first delivery only (a redelivery is not
 * re-run; the next merge catches up). Logged, never thrown.
 */
export async function updateBaselines(
  deps: Pick<WebhookDeps, "onBaselineSourceMoved">,
  record: CodeHostEvent,
): Promise<void> {
  if (!deps.onBaselineSourceMoved || !movesDefaultBranch(record)) return;
  if (!isBaselineSource(record)) return;
  try {
    await deps.onBaselineSourceMoved();
  } catch (err) {
    log("ERROR", "webhook baseline auto update failed", {
      deliveryId: record.deliveryId,
      error: errorText(err),
    });
  }
}
