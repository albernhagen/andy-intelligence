import type { CodeHostEvent, Project } from "@andy/contracts";
import {
  PrTouchesCheck,
  PullRequestSweep,
  PullRequestTickets,
  ReleaseNoteRecorder,
  tagReleaseOnMerge,
} from "@andy/domain";
import { MERGE_DELIVERY_BUDGET_MS, updateBranchSha } from "./settings-rollout";
import { bounded } from "./webhook-bounded";
import { errorText, log, type WebhookDeps } from "./webhook-deps";
import { movesDefaultBranch } from "./webhook-push";

// Split from webhooks.ts (AI-1399): pull request deliveries. Each step only acts on a pull
// request event; the delivery is already recorded, so a failure is logged, never retried.

/** A release this merge tagged (or found tagged at its merge commit), for the settings rollout. */
export interface Release {
  sha: string;
  tag: string;
}

/** The delivery's ticket steps for a pull request; each logs its failure and never throws. */
export interface PullRequestSteps {
  /** AI-537: tickets whose merge or close delivery was missed catch up, hourly per project. */
  sweep: PullRequestSweep;
  moveTicket(record: CodeHostEvent, project: Project): Promise<void>;
  checkTouches(record: CodeHostEvent, project: Project): Promise<void>;
  recordNote(record: CodeHostEvent, project: Project): Promise<void>;
}

/** What is left of the merge delivery's time budget, never below 0 (AI-577). */
function budgetLeft(receivedMs: number): number {
  return Math.max(0, MERGE_DELIVERY_BUDGET_MS - (Date.now() - receivedMs));
}

export function pullRequestSteps(deps: WebhookDeps, now: () => Date): PullRequestSteps {
  const { codeHost, tracker, runs, fileLeases } = deps;
  // AI-181: the Verifying switch is `VERIFYING_SWITCH` (off); files only read once it's on.
  const prTicketOptions = { files: codeHost, leases: fileLeases ?? null };
  const prTickets = new PullRequestTickets(deps.tickets, tracker, prTicketOptions);
  const sweep = new PullRequestSweep(tracker, codeHost, prTickets, now);
  const wake = deps.wakeBuildQueue ?? null; // AI-1232: a freed lease starts the next.
  const touchesCheck = new PrTouchesCheck(codeHost, tracker, runs, fileLeases ?? null, wake);
  const notes = deps.releaseNotes
    ? new ReleaseNoteRecorder(codeHost, tracker, deps.releaseNotes, now, runs)
    : null;

  /** Andy moves the ticket by hand from the failure's log line. */
  async function moveTicket(record: CodeHostEvent, project: Project) {
    if (record.kind !== "pull_request") return;
    const fields = { deliveryId: record.deliveryId, pr: record.pullRequest.number };
    try {
      const outcome = await prTickets.apply(record, project);
      log("INFO", "webhook ticket update", { ...fields, ...outcome });
      // AI-730: a PR naming no ticket closed; the ticket that owned it (if any) has nothing left.
      const pr = record.pullRequest;
      if (
        outcome.result === "ignored" &&
        outcome.reason === "no_key" &&
        record.action === "closed" &&
        !pr.fromFork
      ) {
        await deps.unownedPrs?.closed(project, record.repo, pr.number, pr.state === "merged");
      }
      // AI-626: a PR linked to a ticket merged into the default branch counts on the dashboards.
      if (outcome.result === "linked" && outcome.outcome === "merged" && pr.intoDefaultBranch) {
        await deps.prOutcomes?.merged(
          project,
          record.repo,
          pr.number,
          record.receivedAt,
          outcome.ticket ?? null,
        );
        // AI-944: a ticket whose build failed or needed a fix task becomes an eval case.
        await deps.evalCandidates?.ticketMerged(project, record.repo, pr, outcome.ticket);
      }
    } catch (err) {
      log("ERROR", "webhook ticket update failed", { ...fields, error: errorText(err) });
    }
  }

  /** AI-854: a warning, never a hold; AI-1168: narrows the lease. */
  async function checkTouches(record: CodeHostEvent, project: Project) {
    if (record.kind !== "pull_request") return;
    const fields = { deliveryId: record.deliveryId, pr: record.pullRequest.number };
    try {
      const outcome = await touchesCheck.check(record, project);
      if (outcome.result !== "ignored")
        log("INFO", "webhook touches check", { ...fields, ...outcome });
    } catch (err) {
      log("ERROR", "webhook touches check failed", { ...fields, error: errorText(err) });
    }
  }

  /** A missing note shows as a gap on the What's new page. */
  async function recordNote(record: CodeHostEvent, project: Project) {
    if (!notes || record.kind !== "pull_request") return;
    const fields = { deliveryId: record.deliveryId, pr: record.pullRequest.number };
    try {
      const outcome = await notes.record(record, project);
      if (outcome.result !== "recorded") return;
      // A failed read still stored a "no note" row; the warning says why it has no text.
      log(outcome.readError ? "WARNING" : "INFO", "webhook release note", {
        ...fields,
        ...outcome,
      });
    } catch (err) {
      log("ERROR", "webhook release note failed", { ...fields, error: errorText(err) });
    }
  }

  return { sweep, moveTicket, checkTouches, recordNote };
}

/** AI-786: a push to a PR checks its stale update-from-main flag, waited on ≤ 3 s. */
export async function checkPushed(
  deps: Pick<WebhookDeps, "onPullRequestPushed">,
  record: CodeHostEvent,
  project: Project,
): Promise<void> {
  if (record.kind !== "pull_request" || record.action !== "synchronize") return;
  const check = deps.onPullRequestPushed?.(project, record.repo, record.pullRequest);
  if (check) await bounded("stale update-from-main flag check", check, project.id);
}

/**
 * AI-416 (ADR-0168): a merge into the baseline source's default branch whose CLI pin names a
 * missing tag gets that tag. Runs on redeliveries too (creating is idempotent); logged, never
 * retried: a redelivery or the next merge tags it while it's missing. Returns this merge's own
 * tag (new, or there already from a first delivery) for the settings rollout, else null.
 */
export async function tagRelease(
  deps: Pick<WebhookDeps, "codeHost">,
  record: CodeHostEvent,
): Promise<Release | null> {
  if (record.kind !== "pull_request") return null;
  const fields = { deliveryId: record.deliveryId, pr: record.pullRequest.number };
  try {
    const outcome = await tagReleaseOnMerge(deps.codeHost, record);
    if (outcome.result === "skipped") return null;
    // off-main: the tag was made outside this flow, on a commit main lacks (R-AI-416).
    const severity = outcome.result === "off-main" ? "ERROR" : "INFO";
    log(severity, "webhook release tag", { ...fields, ...outcome });
    const own = outcome.result !== "off-main" && outcome.sha === record.pullRequest.mergeSha;
    return own ? { sha: outcome.sha!, tag: outcome.tag } : null;
  } catch (err) {
    log("ERROR", "webhook release tag failed", { ...fields, error: errorText(err) });
    return null;
  }
}

/**
 * AI-429 (ADR-0173): rolls the release's settings out to the managed repos. Slow (up to
 * `ROLLOUT_DEADLINE_MS`), so it runs last: the sync and the merge queue never wait for it.
 * Idempotent, so a redelivery retries it. Logged, never thrown.
 */
export async function rollOut(
  deps: Pick<WebhookDeps, "rollOutSettings">,
  release: Release | null,
  deliveryId: string,
): Promise<void> {
  if (!release || !deps.rollOutSettings) return;
  try {
    await deps.rollOutSettings(release.sha, release.tag);
  } catch (err) {
    const error = errorText(err);
    log("ERROR", "webhook settings rollout failed", { deliveryId, ...release, error });
  }
}

/**
 * AI-564: a baseline PR merged into a managed repo sets the new repo up. Runs on redeliveries
 * too (idempotent: only missing settings are written). Logged, never thrown.
 */
export async function setUpNewRepo(
  deps: Pick<WebhookDeps, "onBaselinePrMerged">,
  record: CodeHostEvent,
  project: Project,
): Promise<void> {
  if (!deps.onBaselinePrMerged || record.kind !== "pull_request") return;
  const pr = record.pullRequest;
  if (!movesDefaultBranch(record) || pr.fromFork || !pr.headRef.startsWith("baseline/")) return;
  try {
    await deps.onBaselinePrMerged(project, record.repo, pr.headRef);
  } catch (err) {
    const error = errorText(err);
    log("ERROR", "webhook new repo setup failed", { deliveryId: record.deliveryId, error });
  }
}

/** AI-694: an update PR closed unmerged (not from a fork); first delivery only. Never throws. */
export async function afterUpdateClosed(
  deps: Pick<WebhookDeps, "onUpdatePrClosed">,
  record: CodeHostEvent,
  receivedMs: number,
): Promise<void> {
  if (!deps.onUpdatePrClosed || record.kind !== "pull_request") return;
  const pr = record.pullRequest;
  if (record.action !== "closed" || pr.state === "merged" || pr.fromFork) return;
  if (!pr.intoDefaultBranch || !updateBranchSha(pr.headRef)) return;
  const budgetMs = budgetLeft(receivedMs);
  await deps.onUpdatePrClosed({ repo: record.repo, budgetMs }).catch((err: unknown) => {
    log("ERROR", "webhook update-close restore failed", { error: String(err) });
  });
}

/**
 * AI-577: after a merge into a default branch, the settings follow-up (see the dep). Never from a
 * fork, and only with the merge commit known; the caller runs a managed repo's on the first
 * delivery only and the source's on redeliveries too (idempotent). Logged, never thrown.
 */
export async function afterMerge(
  deps: Pick<WebhookDeps, "onDefaultBranchMerge">,
  record: CodeHostEvent,
  receivedMs: number,
): Promise<void> {
  if (!deps.onDefaultBranchMerge || record.kind !== "pull_request") return;
  const pr = record.pullRequest;
  if (!movesDefaultBranch(record) || pr.fromFork || !pr.mergeSha) return;
  try {
    await deps.onDefaultBranchMerge({
      repo: record.repo,
      number: pr.number,
      headRef: pr.headRef,
      headSha: pr.headSha,
      mergeSha: pr.mergeSha,
      budgetMs: budgetLeft(receivedMs),
    });
  } catch (err) {
    const error = errorText(err);
    log("ERROR", "webhook settings follow-up failed", { deliveryId: record.deliveryId, error });
  }
}
