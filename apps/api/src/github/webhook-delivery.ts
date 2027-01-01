import type { CodeHostEvent, Project } from "@andy/contracts";
import { type ChecksRunning, PrSummaryCards } from "@andy/domain";
import { asCaller } from "../read-meter";
import { bounded, hourlySweeps, writeCard } from "./webhook-bounded";
import { checksRunningFor, onCheckFinished, onWorkflowRunFinished } from "./webhook-check-run";
import { log, type Step, type WebhookDeps } from "./webhook-deps";
import { onMainChecked } from "./webhook-main-checks";
import { advancesQueueAgain, mergeQueueSteps } from "./webhook-merge-queue";
import {
  afterMerge,
  afterUpdateClosed,
  checkPushed,
  pullRequestSteps,
  rollOut,
  setUpNewRepo,
  tagRelease,
} from "./webhook-pull-request";
import {
  isBaselineSource,
  movesDefaultBranch,
  recordSystemReview,
  syncOnMove,
  updateBaselines,
} from "./webhook-push";
import { reviewOnPrEdit, reviewOnPrUpdate, reviewOverrideOnPr } from "./webhook-reviews";
import { evalRunOnPrUpdate } from "./webhook-task-evals";

// Split from webhooks.ts (AI-1399): the steps a recorded delivery runs, in order. Each event
// kind's steps live in its own file; a step for another kind returns at once.

/** A delivery that passed the receiver's checks and is now in the event log. */
export interface Delivery {
  record: CodeHostEvent;
  /** "duplicate": a redelivery; only the idempotent steps run again. */
  result: "recorded" | "duplicate";
  project: Project;
  /** `webhook <event>[.<action>]`: the caller name its GitHub calls count under (AI-917). */
  delivery: string;
  /** When the delivery arrived (AI-577: the merge follow-up budgets against it). */
  receivedMs: number;
}

/** Runs a delivery's steps; resolves false when the update-from-main sync failed (answer 500). */
export type DeliveryHandler = (d: Delivery) => Promise<boolean>;

export function deliveryHandler(deps: WebhookDeps, now: () => Date): DeliveryHandler {
  const prs = pullRequestSteps(deps, now);
  const queue = mergeQueueSteps(deps, now);
  const quotaLow = () => deps.gitHubQuotaLow?.() ?? false;

  /** First delivery only. True when the gate or an auto offer already advanced the queue. */
  async function firstDelivery(d: Delivery, running: ChecksRunning | null, step: Step) {
    const { record, project, delivery } = d;
    await prs.moveTicket(record, project);
    await deps.changeRecords?.pullRequestClosed(project, record); // AI-941: never throws
    // After the move, so the card shows the ticket's new stage.
    // AI-917: low on GitHub calls: skip what the next event or sweep redoes anyway.
    const low = quotaLow();
    if (low) log("INFO", "GitHub calls low: optional webhook work skipped", { delivery });
    if (!low && deps.prCards && PrSummaryCards.follows(record)) {
      const cards = deps.prCards;
      await bounded(
        "pr summary card",
        step("pr summary card", () => writeCard(cards, record, project)),
        project.id,
      );
    }
    await reviewOverrideOnPr(deps.onReviewOverride, record, project, step); // before any merge
    let queueAdvanced = await step("gate", () => queue.applyGate(record, project, running));
    // ADR-0223: a clean session PR joins the queue on its own under all-clean.
    if (!low && (await step("auto offer", () => queue.offerSessionPrs(record, project, running)))) {
      queueAdvanced = true;
    }
    await onCheckFinished(deps, record, project, running, step);
    if (!low) await step("touches check", () => prs.checkTouches(record, project));
    await prs.recordNote(record, project);
    await checkPushed(deps, record, project);
    await evalRunOnPrUpdate(deps.onPullRequestForEvals, record, project.id, step);
    await reviewOnPrUpdate(deps.onPullRequestForReviews, record, project, step);
    await reviewOnPrEdit(deps.onPullRequestEdited, record, project, step);
    return queueAdvanced;
  }

  return async (d) => {
    const { record, result, project, receivedMs } = d;
    const step: Step = (n, fn) => asCaller(`${d.delivery}: ${n}`, fn);
    const running = checksRunningFor(deps, record);
    const recorded = result === "recorded";
    const queueAdvanced = recorded ? await firstDelivery(d, running, step) : false;
    await onWorkflowRunFinished(deps, record, project, step, recorded);
    await recordSystemReview(deps, record, project);
    // Idempotent, so a redelivery retries a refused or failed tag (AI-416).
    const release = await tagRelease(deps, record);
    const synced = await step("branch moved", () => syncOnMove(deps, record, project));
    if (advancesQueueAgain(result, queueAdvanced, movesDefaultBranch(record))) {
      await step("merge queue", () => queue.advanceQueue(record, running));
    }
    // AI-1566: after the queue, which settles the same round itself while a PR waits in it.
    if (recorded) await step("main checks", () => onMainChecked(deps, record, project, running));
    await rollOut(deps, release, record.deliveryId);
    await setUpNewRepo(deps, record, project);
    // First delivery only: a redelivery re-runs nothing here; the next merge catches up.
    if (recorded) await updateBaselines(deps, record);
    // Its deadline is what's left of the delivery's budget (AI-577), so it runs before the
    // sweep below, which may wait 3 s (AI-694: MEDI's apply got 4.5 s and timed out).
    // The source's follow-up is idempotent, so a redelivery retries it; a managed repo's apply
    // runs on the first delivery only.
    if (recorded || isBaselineSource(record)) await afterMerge(deps, record, receivedMs);
    if (recorded) await afterUpdateClosed(deps, record, receivedMs);
    // AI-537: any delivery from the project may start its hourly sweeps, each waited on ≤ 3 s.
    if (recorded && !quotaLow()) {
      await hourlySweeps(project, step, {
        prs: prs.sweep,
        fixes: deps.onFixSweep,
        unowned: deps.unownedPrs,
        budget: deps.gitHubCallBudget,
      });
    }
    return synced;
  };
}
