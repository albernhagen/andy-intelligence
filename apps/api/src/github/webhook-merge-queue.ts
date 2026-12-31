import type { CodeHostEvent, Project } from "@andy/contracts";
import {
  type ChecksRunning,
  effectiveMergeMode,
  PullRequestGate,
  sessionPrsToOffer,
} from "@andy/domain";
import { errorText, log, type WebhookDeps } from "./webhook-deps";
import { movesDefaultBranch } from "./webhook-push";

// Split from webhooks.ts (AI-1399): the review gate, the session PR offer and the merge queue.

/** The delivery's gate, auto offer and queue steps; each logs its failure and never throws. */
export interface MergeQueueSteps {
  /** True when the gate offered a PR to the merge queue (which advanced it). */
  applyGate(
    record: CodeHostEvent,
    project: Project,
    running: ChecksRunning | null,
  ): Promise<boolean>;
  /** True when a session PR was queued or merged, which advanced the queue. */
  offerSessionPrs(
    record: CodeHostEvent,
    project: Project,
    running: ChecksRunning | null,
  ): Promise<boolean>;
  advanceQueue(record: CodeHostEvent, running: ChecksRunning | null): Promise<void>;
}

export function mergeQueueSteps(deps: WebhookDeps, now: () => Date): MergeQueueSteps {
  const gate = new PullRequestGate(
    deps.codeHost,
    deps.tracker,
    deps.runs,
    deps.tickets,
    now,
    deps.reviewFindings ?? null,
    deps.mergeQueue ?? null,
    // A behind PR at the head of the merge queue asks for a sync tick (ADR-0083).
    deps.onDefaultBranchMoved ?? null,
  );
  const queue = deps.mergeQueue ?? null;
  gate.leases = deps.fileLeases ?? null; // AI-1182: a PR only Andy merges holds no lease.
  const fixLook = deps.onCheckCompleted;
  // AI-1484: a merge refused over code scanning alerts goes to a fix task.
  gate.fixLook = fixLook ? (project, check) => fixLook(project, check, null) : null;
  gate.reviewedFromMain = deps.reviewedFromMain ?? null; // AI-1434
  gate.wake = deps.wakeBuildQueue ?? null; // AI-1232: a freed lease starts the next.

  /** As above: logged, never retried. Any error leaves the PR unmerged, for Andy. */
  async function applyGate(
    record: CodeHostEvent,
    project: Project,
    checksRunning: ChecksRunning | null,
  ): Promise<boolean> {
    try {
      const results = await gate.apply(record, project, checksRunning);
      if (results.length) log("INFO", "webhook gate", { deliveryId: record.deliveryId, results });
      return results.some((r) => r.result === "queued" || r.result === "merged");
    } catch (err) {
      const error = errorText(err);
      log("ERROR", "webhook gate failed", { deliveryId: record.deliveryId, error });
      return false;
    }
  }

  /**
   * ADR-0223: a delivery that may have made a session PR clean offers it to the merge queue
   * (under all-clean only; the callee checks). Logged, never thrown: the next event offers it again.
   */
  async function offerSessionPrs(
    record: CodeHostEvent,
    project: Project,
    checksRunning: ChecksRunning | null,
  ): Promise<boolean> {
    if (!deps.autoOfferSessionPr || effectiveMergeMode(project) !== "all-clean") return false;
    try {
      const numbers = await sessionPrsToOffer(record, checksRunning);
      let advanced = false;
      for (const n of numbers) {
        const result = await deps.autoOfferSessionPr(project, record.repo, n);
        if (result === "queued" || result === "merged") advanced = true;
        log("INFO", "webhook auto offer", { deliveryId: record.deliveryId, pr: n, result });
      }
      return advanced;
    } catch (err) {
      log("ERROR", "webhook auto offer failed", {
        deliveryId: record.deliveryId,
        error: errorText(err),
      });
      return false;
    }
  }

  /**
   * AI-110: moves the merge queue on from this event (checks or a push on the head PR, main
   * moving, or a check finishing on main's red tip while the queue is held: AI-382). Logged, never retried: the next event in the repo advances it again.
   */
  async function advanceQueue(record: CodeHostEvent, checksRunning: ChecksRunning | null) {
    if (!queue) return;
    // AI-574: a check starting, or a workflow run's own event, changes no verdict: only a check's
    // result, a PR event or main moving advance the queue.
    if (record.kind === "workflow_run") return;
    if (record.kind === "check_run" && record.action !== "completed") return;
    const numbers =
      record.kind === "check_run"
        ? record.checkRun.pullRequestNumbers
        : record.kind === "pull_request"
          ? [record.pullRequest.number]
          : [];
    try {
      // A check completed on main's red tip wakes a held queue (AI-382): main's checks name no PR.
      const completedCheckSha =
        record.kind === "check_run" && record.checkRun.status === "completed"
          ? record.checkRun.headSha
          : null;
      const outcomes = await queue.advanceFor(
        record.repo,
        numbers,
        movesDefaultBranch(record),
        completedCheckSha,
        checksRunning,
      );
      if (outcomes.length) {
        log("INFO", "webhook merge queue", { deliveryId: record.deliveryId, outcomes });
      }
    } catch (err) {
      log("ERROR", "webhook merge queue failed", {
        deliveryId: record.deliveryId,
        error: errorText(err),
      });
    }
  }

  return { applyGate, offerSessionPrs, advanceQueue };
}

/**
 * AI-574: whether the webhook advances the merge queue after the gate ran. A first delivery only;
 * not when the gate's own offer already advanced it for this event, unless main moved (that
 * advance re-judges every entry against the new tip).
 */
export function advancesQueueAgain(
  result: "recorded" | "duplicate",
  gateOffered: boolean,
  defaultBranchMoved: boolean,
): boolean {
  return result === "recorded" && (!gateOffered || defaultBranchMoved);
}
