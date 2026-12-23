import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  DeliveryId,
  type CheckRun,
  type CodeEventLog,
  type CodeHost,
  type CodeHostEvent,
  type Project,
  type PullRequest,
  type ReleaseNoteStore,
  type RunStore,
  type WorkTracker,
  type ReviewFindingSource,
} from "@andy/contracts";
import {
  type ChecksRunning,
  effectiveMergeMode,
  type MergeQueue,
  PrSummaryCards,
  PullRequestGate,
  PullRequestSweep,
  PrTouchesCheck,
  PullRequestTickets,
  ReleaseNoteRecorder,
  projectForRepo,
  requiredChecksRunning,
  sessionPrsToOffer,
  type SystemReviewService,
  type PrOutcomes,
  type TaskEvalCandidates,
  type DeployFixes,
  type UnownedPullRequests,
  type FileLeases,
  tagReleaseOnMerge,
  type TicketService,
} from "@andy/domain";
import {
  WebhookPayloadError,
  isBranchPush,
  PLATFORM_REPO,
  isRecordedEvent,
  toCodeHostEvent,
  verifySignature,
  webhookRepo,
} from "@andy/github";
import type { AuthEnv } from "../auth";
import { FixedWindowLimiter } from "../mcp/rate-limit";
import { asCaller, noteCaller, noteProject } from "../read-meter";
import type { RouteModule } from "../services";
import { gitHubQuotaLow } from "./call-meter";
import { autoOffer, bounded, bumpCheck, hourlySweeps, writeCard } from "./webhook-bounded";
import { ConnectedCodeHost } from "./connection";
import { BASELINE_SOURCE } from "./registration";
import { BaselineSettingsService } from "./baseline-settings";
import { NewProjectSetup } from "./new-project-setup";
import { defaultBranchMergeFollowUps } from "./merge-follow-ups";
import { type EvalRunDeps, evalRunOnPrUpdate, evalRunsOnPrs } from "./webhook-task-evals";
import { MERGE_DELIVERY_BUDGET_MS, SettingsRollout, updateBranchSha } from "./settings-rollout";

/**
 * GitHub App webhook receiver (ADR-0041, ADR-0043: secret read from the connection). Order of checks: body cap → HMAC → rate cap →
 * event type → registered repo → record once by delivery ID → (pull requests, first delivery
 * only) move the linked ticket (AI-14), run the gate, store a release note on merge (AI-159). Nothing is stored before the signature checks out, and
 * only deliveries about registered repos are stored. The rate cap counts signed deliveries
 * only, so unsigned floods can't lock GitHub out. A merge into the baseline source repo
 * also gets its CLI release tag (AI-416).
 */

export const WEBHOOK_PATH = "/webhooks/github";
/** GitHub's own cap is 25 MB; PR/check/workflow payloads are tens of KB (ADR-0028). */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
/** Signed deliveries per instance per minute (bounds Firestore work); max 2 instances (ADR-0028). */
export const WEBHOOK_RATE_LIMIT = 300;
/** How long the repo → project map is reused; a new registration applies within this time. */
export const REPO_INDEX_TTL_MS = 60_000;

/** AI-884: `onPullRequestForEvals` starts a task eval run on a platform PR (`EvalRunDeps`). */
export interface WebhookDeps extends EvalRunDeps {
  /** The webhook secret, or null before GitHub is connected (deliveries then get 503). */
  secret: () => Promise<string | null>;
  /**
   * AI-917: true while the App's GitHub calls for the hour are nearly used up: work the next
   * event or sweep redoes (auto offers, PR summary cards, PR sweeps) is skipped. Absent: never.
   */
  gitHubQuotaLow?: () => boolean;
  events: CodeEventLog;
  tracker: WorkTracker;
  /** The app's ticket rules, with its run canceller (a merge stops the ticket's runs). */
  tickets: TicketService;
  /** For the review gate (AI-34): reads PRs and checks, merges with the App's identity. */
  codeHost: CodeHost;
  runs: RunStore;
  /**
   * The default branch of the project's repo moved (AI-72): queue sync runs for open agent PRs.
   * Called after a default-branch push and after a PR merges into it, on a redelivery too.
   * Resolves false when the tick failed (it logs why). Must not throw.
   */
  onDefaultBranchMoved?: (projectId: string) => Promise<boolean>;
  /** AI-786: a push to an open PR (first delivery); a clean PR drops its conflict flag. */
  onPullRequestPushed?: (project: Project, repo: string, pr: PullRequest) => Promise<boolean>;
  /**
   * A check finished on these PRs' head (first delivery only): the fix-run dispatcher looks
   * whether required checks failed on an agent PR (AI-443, ADR-0178). Must not throw.
   */
  onCheckCompleted?: (
    project: Project,
    check: Pick<CheckRun, "headSha" | "pullRequestNumbers" | "headBranch">,
    checksRunning: ChecksRunning | null,
  ) => Promise<void>;
  /** AI-974: the hourly fix sweep (`CiFixRuns.maybeSweep`) for missed check deliveries. */
  onFixSweep?: ((project: Project) => Promise<unknown>) | null;
  /** Release notes (AI-159): a PR merged into the default branch stores one. Off when unset. */
  releaseNotes?: ReleaseNoteStore | undefined;
  /**
   * Baseline settings rollout (AI-429): applies a release's GitHub settings to every registered
   * repo. Called once the merge's release tag exists at that merge commit. Off when unset.
   */
  rollOutSettings?: (sha: string, tag: string) => Promise<unknown>;
  /**
   * AI-564 (ADR-0216): a PR merged into a managed repo's default branch; the callee acts only on
   * the App's baseline PRs (sets a new repo's settings and `agent` environment). Time-boxed by
   * the callee; must not throw. Off when unset.
   */
  onBaselinePrMerged?: (project: Project, repo: string, headRef: string) => Promise<unknown>;
  /**
   * ADR-0202: the baseline source's default branch moved, so managed repos that differ get an
   * update PR. Capped and time-boxed by the callee; must not throw. Off when unset.
   */
  onBaselineSourceMoved?: () => Promise<unknown>;
  /**
   * AI-577: a PR merged into a registered repo's default branch: a managed repo's baseline update
   * PR gets its settings applied; a source PR that changed a ruleset file asks Andy to apply it.
   * The callee decides which, is bounded and must not throw. Off when unset.
   */
  onDefaultBranchMerge?: (pr: {
    repo: string;
    number: number;
    headRef: string;
    /** The PR's head commit when it merged (AI-882: a task eval run counts only if it ran this). */
    headSha: string;
    mergeSha: string;
    /** What is left of the delivery's time budget (`MERGE_DELIVERY_BUDGET_MS`), never below 0. */
    budgetMs: number;
  }) => Promise<unknown>;
  /**
   * AI-694: a managed repo's update PR closed unmerged. Its open may have required checks only
   * its workflows run, so the callee restores the recorded version's ruleset unless a newer update
   * PR is open. Bounded by `budgetMs`, must not throw. Off when unset.
   */
  onUpdatePrClosed?: (pr: { repo: string; budgetMs: number }) => Promise<unknown>;
  /**
   * Review findings per PR head (ADR-0097), for the merge verdict (AI-215). Unset: the verdict
   * can't see open should-fix findings, so nothing merges into the default branch.
   */
  reviewFindings?: ReviewFindingSource | undefined;
  /**
   * ADR-0223 (AI-614): offers a session PR to the merge queue when it is clean under merge mode
   * `all-clean` (`PullRequestMerger.autoOffer`). Capped by the callee; must not throw. Off when
   * unset: session PRs wait for `merge_pr`.
   */
  autoOfferSessionPr?: (project: Project, repo: string, number: number) => Promise<string>;
  /**
   * The merge queue per repo (AI-110), shared with `merge_pr`. Unset (tests): the gate's own
   * in-memory queue.
   */
  mergeQueue?: MergeQueue | null;
  /**
   * The system review record (AI-583, ADR-0218): a merged weekly security review PR is recorded
   * as a security run (one file read). Idempotent; never throws. Off when unset.
   */
  systemReviews?: Pick<SystemReviewService, "recordSecurityReviewMerge"> | null;
  /**
   * AI-665 (ADR-0238): writes the summary card into each linked PR's description, in every
   * registered repo. First delivery only, after the ticket moved; never throws. Off when unset.
   */
  prCards?: Pick<PrSummaryCards, "refresh"> | null;
  /** AI-626: each PR's failed checks and its merge, for the dashboards; absent: not recorded. */
  prOutcomes?: Pick<PrOutcomes, "checkCompleted" | "merged"> | null;
  /** AI-944: a linked PR's merge records an eval case; never throws. Off when unset. */
  evalCandidates?: Pick<TaskEvalCandidates, "ticketMerged"> | null;
  /**
   * AI-726 (ADR-0251): a finished workflow run (first delivery only); a failed deploy on the
   * default branch files its fix ticket, a good one notes it. Never throws. Off when unset.
   */
  deployFixes?: Pick<DeployFixes, "workflowRunCompleted"> | null;
  /**
   * AI-730 (ADR-0253): PRs no ticket owns. Hourly per project like the PR sweep; a closed PR
   * naming no ticket cancels its owner ticket. Never throws. Off when unset.
   */
  unownedPrs?: Pick<UnownedPullRequests, "maybeSweep" | "closed"> | null;
  /** File leases a merged or closed PR releases (ADR-0307); an open PR's narrow (AI-1168). */
  fileLeases?: Pick<FileLeases, "release" | "narrow"> | null;
  now?: () => Date;
}

function log(
  severity: "INFO" | "WARNING" | "ERROR",
  message: string,
  fields: Record<string, unknown> = {},
) {
  console.log(JSON.stringify({ severity, message, component: "github-webhook", ...fields }));
}

/** Caches the project list briefly so a burst of deliveries costs one Firestore list. */
export class RepoIndex {
  private projects: Project[] = [];
  private loadedAt = -Infinity;

  constructor(
    private readonly tracker: WorkTracker,
    private readonly now: () => number = Date.now,
  ) {}

  async projectFor(repo: string): Promise<Project | null> {
    if (this.now() - this.loadedAt >= REPO_INDEX_TTL_MS) {
      this.projects = await this.tracker.listProjects();
      this.loadedAt = this.now();
    }
    return projectForRepo(this.projects, repo);
  }
}

export function registerGitHubWebhook(app: Hono<AuthEnv>, deps: WebhookDeps): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(WEBHOOK_RATE_LIMIT, 60_000, () => now().getTime());
  const repos = new RepoIndex(deps.tracker, () => now().getTime());
  // AI-181: the Verifying switch is `VERIFYING_SWITCH` (off); files only read once it's on.
  const prTicketOptions = { files: deps.codeHost, leases: deps.fileLeases ?? null };
  const prTickets = new PullRequestTickets(deps.tickets, deps.tracker, prTicketOptions);
  // AI-537: tickets whose merge or close delivery was missed catch up, hourly per project.
  const sweep = new PullRequestSweep(deps.tracker, deps.codeHost, prTickets, now);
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
  const { codeHost, tracker, runs, fileLeases } = deps;
  gate.leases = fileLeases ?? null; // AI-1182: a PR only Andy merges holds no lease.
  const touchesCheck = new PrTouchesCheck(codeHost, tracker, runs, fileLeases ?? null);
  const notes = deps.releaseNotes
    ? new ReleaseNoteRecorder(deps.codeHost, deps.tracker, deps.releaseNotes, now, deps.runs)
    : null;

  /**
   * The delivery is already recorded, so a failure here is logged, not retried: a redelivery
   * would be a duplicate. Andy moves the ticket by hand from the log line.
   */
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
      if (
        outcome.result === "linked" &&
        outcome.outcome === "merged" &&
        record.pullRequest.intoDefaultBranch
      ) {
        await deps.prOutcomes?.merged(
          project,
          record.repo,
          record.pullRequest.number,
          record.receivedAt,
          outcome.ticket ?? null,
        );
        // AI-944: a ticket whose build failed or needed a fix task becomes an eval case.
        await deps.evalCandidates?.ticketMerged(project, record.repo, pr, outcome.ticket);
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      log("ERROR", "webhook ticket update failed", { ...fields, error: error.message });
    }
  }

  /** As above: logged, never retried. Any error leaves the PR unmerged, for Andy. True when the gate offered a PR to the merge queue (which advanced it). */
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
      const error = err instanceof Error ? err : new Error(String(err));
      log("ERROR", "webhook gate failed", { deliveryId: record.deliveryId, error: error.message });
      return false;
    }
  }

  /** AI-854: a warning, never a hold; AI-1168: narrows the lease. Logged, never retried. */
  async function checkTouches(record: CodeHostEvent, project: Project) {
    if (record.kind !== "pull_request") return;
    const fields = { deliveryId: record.deliveryId, pr: record.pullRequest.number };
    try {
      const outcome = await touchesCheck.check(record, project);
      if (outcome.result !== "ignored")
        log("INFO", "webhook touches check", { ...fields, ...outcome });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      log("ERROR", "webhook touches check failed", { ...fields, error: error.message });
    }
  }

  /** As above: logged, never retried. A missing note shows as a gap on the What's new page. */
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
      const error = err instanceof Error ? err : new Error(String(err));
      log("ERROR", "webhook release note failed", { ...fields, error: error.message });
    }
  }

  /**
   * AI-416 (ADR-0168): a merge into the baseline source's default branch whose CLI pin names a
   * missing tag gets that tag. Runs on redeliveries too (creating is idempotent); logged, never
   * retried: a redelivery or the next merge tags it while it's missing. Returns this merge's own
   * tag (new, or there already from a first delivery) for the settings rollout, else null.
   */
  async function tagRelease(record: CodeHostEvent): Promise<{ sha: string; tag: string } | null> {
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
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "webhook release tag failed", { ...fields, error });
      return null;
    }
  }

  /**
   * AI-429 (ADR-0173): rolls the release's settings out to the managed repos. Slow (up to
   * `ROLLOUT_DEADLINE_MS`), so it runs last: the sync and the merge queue never wait for it.
   * Idempotent, so a redelivery retries it. Logged, never thrown.
   */
  async function rollOut(release: { sha: string; tag: string } | null, deliveryId: string) {
    if (!release || !deps.rollOutSettings) return;
    try {
      await deps.rollOutSettings(release.sha, release.tag);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "webhook settings rollout failed", { deliveryId, ...release, error });
    }
  }

  /**
   * AI-564: a baseline PR merged into a managed repo sets the new repo up. Runs on redeliveries
   * too (idempotent: only missing settings are written). Logged, never thrown.
   */
  async function setUpNewRepo(record: CodeHostEvent, project: Project) {
    if (!deps.onBaselinePrMerged || record.kind !== "pull_request") return;
    const pr = record.pullRequest;
    if (!movesDefaultBranch(record) || pr.fromFork || !pr.headRef.startsWith("baseline/")) return;
    try {
      await deps.onBaselinePrMerged(project, record.repo, pr.headRef);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "webhook new repo setup failed", { deliveryId: record.deliveryId, error });
    }
  }

  /**
   * ADR-0202: a move of the baseline source's default branch opens update PRs in managed repos.
   * Runs last (after the settings rollout), on a first delivery only (a redelivery is not
   * re-run; the next merge catches up). Logged, never thrown.
   */
  async function updateBaselines(record: CodeHostEvent) {
    if (!deps.onBaselineSourceMoved || !movesDefaultBranch(record)) return;
    if (record.repo.toLowerCase() !== BASELINE_SOURCE.toLowerCase()) return;
    try {
      await deps.onBaselineSourceMoved();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "webhook baseline auto update failed", { deliveryId: record.deliveryId, error });
    }
  }

  /** AI-694: an update PR closed unmerged (not from a fork); first delivery only. Never throws. */
  async function afterUpdateClosed(record: CodeHostEvent, receivedMs: number) {
    if (!deps.onUpdatePrClosed || record.kind !== "pull_request") return;
    const pr = record.pullRequest;
    if (record.action !== "closed" || pr.state === "merged" || pr.fromFork) return;
    if (!pr.intoDefaultBranch || !updateBranchSha(pr.headRef)) return;
    const budgetMs = Math.max(0, MERGE_DELIVERY_BUDGET_MS - (Date.now() - receivedMs));
    await deps.onUpdatePrClosed({ repo: record.repo, budgetMs }).catch((err: unknown) => {
      log("ERROR", "webhook update-close restore failed", { error: String(err) });
    });
  }

  /**
   * AI-577: after a merge into a default branch, the settings follow-up (see the dep). Never from a
   * fork, and only with the merge commit known; the caller runs a managed repo's on the first
   * delivery only and the source's on redeliveries too (idempotent). Logged, never thrown.
   */
  async function afterMerge(record: CodeHostEvent, receivedMs: number) {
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
        budgetMs: Math.max(0, MERGE_DELIVERY_BUDGET_MS - (Date.now() - receivedMs)),
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "webhook settings follow-up failed", { deliveryId: record.deliveryId, error });
    }
  }

  /**
   * ADR-0223: a delivery that may have made a session PR clean offers it to the merge queue
   * (under all-clean only; the callee checks). True when one was queued or merged, which advanced
   * the queue. Logged, never thrown: the next event offers it again.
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
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "webhook auto offer failed", { deliveryId: record.deliveryId, error });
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
      const error = err instanceof Error ? err.message : String(err);
      log("ERROR", "webhook merge queue failed", { deliveryId: record.deliveryId, error });
    }
  }

  /**
   * Main moved: a push to the default branch, or a PR merged into it (the same move, and the only
   * one an App without the push event sees). Runs on redeliveries too: the tick is idempotent,
   * so a failed one (answered 500, logged) can be redelivered from GitHub; any later tick (a run
   * ending) also catches up, because each tick derives the stale PRs from the host again.
   */
  async function syncOnMove(record: CodeHostEvent, project: Project): Promise<boolean> {
    if (!movesDefaultBranch(record) || !deps.onDefaultBranchMoved) return true;
    log("INFO", "default branch moved: syncing open agent PRs", {
      deliveryId: record.deliveryId,
      projectId: project.id,
    });
    return deps.onDefaultBranchMoved(project.id);
  }

  app.post(
    WEBHOOK_PATH,
    bodyLimit({
      maxSize: MAX_WEBHOOK_BYTES,
      onError: (c) => {
        log("WARNING", "webhook body too large");
        return c.json({ error: "request body too large" }, 413);
      },
    }),
    async (c) => {
      // AI-577: the merge follow-up budgets against time spent since the delivery arrived.
      const receivedMs = Date.now();
      const secret = await deps.secret();
      if (!secret) return c.json({ error: "GitHub is not connected" }, 503);
      const raw = await c.req.text();
      if (!(await verifySignature(secret, raw, c.req.header("x-hub-signature-256")))) {
        log("WARNING", "webhook signature rejected");
        return c.json({ error: "invalid signature" }, 401);
      }
      if (!limiter.tryTake()) {
        log("WARNING", "webhook rate limit hit");
        return c.json({ error: "rate limited" }, 429);
      }

      const event = c.req.header("x-github-event") ?? "";
      const deliveryId = c.req.header("x-github-delivery") ?? "";
      if (!DeliveryId.safeParse(deliveryId).success) {
        return c.json({ error: "missing or invalid delivery id" }, 400);
      }
      if (event === "ping") return c.json({ result: "pong" }, 200);
      if (!isRecordedEvent(event)) {
        log("INFO", "webhook event ignored", { event, deliveryId });
        return c.json({ result: "ignored", reason: "event" }, 202);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        return c.json({ error: "body is not JSON" }, 400);
      }
      // Only branch moves are worth a record: tag pushes and deletions are dropped.
      if (event === "push" && !isBranchPush(payload))
        return c.json({ result: "ignored", reason: "ref" }, 202);
      const repo = webhookRepo(payload);
      const project = repo ? await repos.projectFor(repo) : null;
      if (!project) {
        log("INFO", "webhook for an unregistered repo ignored", { event, deliveryId, repo });
        return c.json({ result: "ignored", reason: "repo" }, 202);
      }

      try {
        const record = toCodeHostEvent(
          { event, deliveryId, projectId: project.id, receivedAt: now().toISOString() },
          payload,
        );
        // Pushes to other branches (every agent push) aren't stored: only main moving matters.
        if (record.kind === "push" && !record.push.defaultBranch)
          return c.json({ result: "ignored", reason: "branch" }, 202);
        const result = await deps.events.record(record);
        // AI-917: GitHub calls below are counted per event and step (`github calls` lines).
        const delivery = `webhook ${event}${record.action ? `.${record.action}` : ""}`;
        noteCaller(delivery);
        noteProject(project.id); // AI-1060: its calls count for the repo's project.
        const step = <T>(n: string, fn: () => Promise<T>) => asCaller(`${delivery}: ${n}`, fn);
        log("INFO", "webhook recorded", {
          event,
          action: record.action,
          deliveryId,
          repo: record.repo,
          projectId: project.id,
          result,
        });
        // AI-574: one shared, lazy read of the head's other required checks per finished check.
        const checksRunning =
          record.kind === "check_run" && record.action === "completed"
            ? requiredChecksRunning(deps.codeHost, record.repo, record.checkRun)
            : null;
        let queueAdvanced = false;
        if (result === "recorded") {
          await moveTicket(record, project);
          await deps.changeRecords?.pullRequestClosed(project, record); // AI-941: never throws
          // After the move, so the card shows the ticket's new stage.
          // AI-917: low on GitHub calls: skip what the next event or sweep redoes anyway.
          const low = deps.gitHubQuotaLow?.() ?? false;
          if (low) log("INFO", "GitHub calls low: optional webhook work skipped", { delivery });
          if (!low && deps.prCards && PrSummaryCards.follows(record)) {
            const cards = deps.prCards;
            await bounded(
              "pr summary card",
              step("pr summary card", () => writeCard(cards, record, project)),
              project.id,
            );
          }
          queueAdvanced = await step("gate", () => applyGate(record, project, checksRunning));
          // ADR-0223: a clean session PR joins the queue on its own under all-clean.
          if (
            !low &&
            (await step("auto offer", () => offerSessionPrs(record, project, checksRunning)))
          ) {
            queueAdvanced = true;
          }
          if (record.kind === "check_run" && record.action === "completed") {
            const check = record.checkRun;
            await step("check completed", async () => {
              await deps.onCheckCompleted?.(project, check, checksRunning);
              await deps.prOutcomes?.checkCompleted(project, record.repo, check);
            });
          }
          if (record.kind === "workflow_run" && record.action === "completed") {
            await step("deploy fix", async () =>
              deps.deployFixes?.workflowRunCompleted(project, record.repo, record.workflowRun),
            );
          }
          if (!low) await step("touches check", () => checkTouches(record, project));
          await recordNote(record, project);
          // AI-786: a push to a PR checks its stale update-from-main flag, waited on ≤ 3 s.
          if (record.kind === "pull_request" && record.action === "synchronize") {
            const check = deps.onPullRequestPushed?.(project, record.repo, record.pullRequest);
            if (check) await bounded("stale update-from-main flag check", check, project.id);
          }
          await evalRunOnPrUpdate(deps.onPullRequestForEvals, record, project.id, step);
        }
        // AI-583: on a redelivery too, so a failed read is retried (a recorded merge reads nothing).
        if (deps.systemReviews && movesDefaultBranch(record)) {
          await bounded(
            "system review record",
            deps.systemReviews.recordSecurityReviewMerge(record, deps.codeHost),
            project.id,
          );
        }
        // Idempotent, so a redelivery retries a refused or failed tag (AI-416).
        const release = await tagRelease(record);
        const synced = await step("branch moved", () => syncOnMove(record, project));
        if (advancesQueueAgain(result, queueAdvanced, movesDefaultBranch(record))) {
          await step("merge queue", () => advanceQueue(record, checksRunning));
        }
        await rollOut(release, record.deliveryId);
        await setUpNewRepo(record, project);
        // First delivery only: a redelivery re-runs nothing here; the next merge catches up.
        if (result === "recorded") await updateBaselines(record);
        // Its deadline is what's left of the delivery's budget (AI-577), so it runs before the
        // sweep below, which may wait 3 s (AI-694: MEDI's apply got 4.5 s and timed out).
        // The source's follow-up is idempotent, so a redelivery retries it; a managed repo's apply
        // runs on the first delivery only.
        const isSource = record.repo.toLowerCase() === BASELINE_SOURCE.toLowerCase();
        if (result === "recorded" || isSource) await afterMerge(record, receivedMs);
        if (result === "recorded") await afterUpdateClosed(record, receivedMs);
        // AI-537: any delivery from the project may start its hourly sweeps, each waited on ≤ 3 s.
        if (result === "recorded" && !(deps.gitHubQuotaLow?.() ?? false)) {
          await hourlySweeps(project, step, sweep, deps.onFixSweep, deps.unownedPrs);
        }
        if (!synced) {
          return c.json({ error: "update-from-main queueing failed; redeliver to retry" }, 500);
        }
        return c.json({ result }, 200);
      } catch (err) {
        if (!(err instanceof WebhookPayloadError)) throw err;
        log("WARNING", err.message, { event, deliveryId, repo });
        return c.json({ error: err.message }, 400);
      }
    },
  );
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

/** A push to the default branch, or a PR merged into it: the same move. */
function movesDefaultBranch(record: CodeHostEvent): boolean {
  return (
    (record.kind === "push" && record.push.defaultBranch) ||
    (record.kind === "pull_request" &&
      record.action === "closed" &&
      record.pullRequest.state === "merged" &&
      record.pullRequest.intoDefaultBranch)
  );
}

/** Listed in `public-routes.ts` (AI-145): GitHub signs webhooks (HMAC). Needs the GitHub App. */
export const publicRoutes: RouteModule = (app, s) => {
  const { connection } = s;
  const github = s.deps.github;
  if (!github || !connection) return;
  registerGitHubWebhook(app, {
    secret: async () => (await connection.get())?.webhookSecret ?? null,
    gitHubQuotaLow: () => gitHubQuotaLow(),
    events: github.events,
    tracker: s.tracker,
    tickets: s.service,
    codeHost: new ConnectedCodeHost(connection),
    runs: s.deps.runs,
    onDefaultBranchMoved: async (projectId) => {
      const synced = await s.syncer.defaultBranchMoved(projectId);
      // AI-518: main moved, so the project's alert groups get their automatic bumps checked even
      // when no one has the inbox open. After the sync, bounded, and never throws.
      // AI-522: and platform manual updates: the source's main moving sweeps every managed project.
      // AI-718: and Autopilot's restarts. All run side by side, each waited on for at most 3 s.
      await Promise.all([
        s.dependencyBumps ? bumpCheck(s.dependencyBumps, projectId) : null,
        s.catchUps ? bounded("manual update check", s.catchUps.moved(projectId), projectId) : null,
        // AI-718: a commit on main may be what a failed task needed; Autopilot restarts it.
        s.autopilotTasks
          ? bounded(
              "autopilot restarts",
              s.autopilotTasks.pass(projectId, "main_commit"),
              projectId,
            )
          : null,
        // AI-741: once per project, a first fill drafts the sections with no text.
        s.firstFill ? bounded("first fill", s.firstFill.auto(projectId), projectId) : null,
      ]);
      return synced;
    },
    onPullRequestPushed: (...args) => s.syncer.prPushed(...args),
    ...evalRunsOnPrs(s.taskEvals, s.changeRecords),
    onCheckCompleted: (project, check, checksRunning) =>
      s.fixer.checkCompleted(project, check, checksRunning),
    onFixSweep: (project) => s.fixer.maybeSweep(project),
    releaseNotes: s.deps.releaseNotes,
    rollOutSettings: (sha, tag) =>
      new SettingsRollout(
        new ConnectedCodeHost(connection),
        s.tracker,
        undefined,
        s.baselineConfigs,
        s.settingsRetry,
      ).rollOut(sha, tag),
    onBaselinePrMerged: (project, repo, headRef) =>
      new NewProjectSetup(new ConnectedCodeHost(connection), s.tracker).baselineMerged(
        project,
        repo,
        headRef,
      ),
    onBaselineSourceMoved: () => s.baselineDrift.autoUpdate(),
    onDefaultBranchMerge: defaultBranchMergeFollowUps(s, connection),
    onUpdatePrClosed: ({ repo, budgetMs }) => {
      const host = new ConnectedCodeHost(connection);
      const rollout = new SettingsRollout(
        host,
        s.tracker,
        budgetMs,
        s.baselineConfigs,
        s.settingsRetry,
      );
      return new BaselineSettingsService(s.tracker, host, rollout).afterUpdateClosed(repo);
    },
    reviewFindings: s.deps.reviewFindings,
    ...autoOffer(s.merges),
    mergeQueue: s.mergeQueue,
    systemReviews: s.systemReviews,
    prOutcomes: s.prOutcomes,
    evalCandidates: s.evalCandidates,
    deployFixes: s.deployFixes,
    unownedPrs: s.unownedPrs,
    fileLeases: s.fileLeases,
    prCards: new PrSummaryCards({
      tracker: s.tracker,
      runs: s.deps.runs,
      milestones: s.deps.milestones ?? null,
      codeHost: new ConnectedCodeHost(connection),
      // PUBLIC_URL: the API and the web UI share the origin (as Needs-you email links).
      appUrl: github.publicUrl.replace(/\/+$/, ""),
      evals: s.deps.taskEvals ? { store: s.deps.taskEvals, repo: PLATFORM_REPO } : null,
    }),
    now: s.now,
  });
};
