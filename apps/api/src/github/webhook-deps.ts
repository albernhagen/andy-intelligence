import type {
  CodeEventLog,
  CodeHost,
  DeploymentStore,
  Project,
  PullRequest,
  ReleaseNoteStore,
  ReviewFindingSource,
  RunStore,
  WorkTracker,
} from "@andy/contracts";
import type {
  CallBudgetReading,
  ChecksRunning,
  CiFixRuns,
  DeployFixes,
  MergeQueue,
  PrOutcomes,
  PrSummaryCards,
  SystemReviewService,
  TaskEvalCandidates,
  TicketService,
  UnownedPullRequests,
  VerificationService,
} from "@andy/domain";
import type { LeaseDeps } from "./webhook-leases";
import type { ReviewStartDeps } from "./webhook-reviews";
import type { EvalRunDeps } from "./webhook-task-evals";

// Split from webhooks.ts (AI-1399): the receiver's dependencies, shared by its event files.

/** AI-884: `onPullRequestForEvals` starts a task eval run on a platform PR (`EvalRunDeps`). */
export interface WebhookDeps extends EvalRunDeps, LeaseDeps, ReviewStartDeps {
  /** The webhook secret, or null before GitHub is connected (deliveries then get 503). */
  secret: () => Promise<string | null>;
  /**
   * AI-917: true while the App's GitHub calls for the hour are nearly used up: work the next
   * event or sweep redoes (auto offers, PR summary cards, PR sweeps) is skipped. Absent: never.
   */
  gitHubQuotaLow?: () => boolean;
  /** AI-1062: the fresh GitHub limit reading the hourly sweeps budget on; absent or null: none. */
  gitHubCallBudget?: () => CallBudgetReading;
  events: CodeEventLog;
  tracker: WorkTracker;
  /** The app's ticket rules, with its run canceller (a merge stops the ticket's runs). */
  tickets: TicketService;
  /** For the review gate (AI-34): reads PRs and checks, merges with the App's identity. */
  codeHost: CodeHost;
  runs: RunStore;
  /**
   * The default branch of `repo`, the project's, moved (AI-72): queue sync runs for open agent PRs.
   * Called after a default-branch push and after a PR merges into it, on a redelivery too.
   * Resolves false when the tick failed (it logs why). Must not throw.
   */
  onDefaultBranchMoved?: (projectId: string, repo: string) => Promise<boolean>;
  /**
   * The merge queue wants a queued PR updated from main: one sync tick. Not `onDefaultBranchMoved`:
   * nothing merged, so it opens no batch of merges (AI-1578). Must not throw.
   */
  onUpdateWanted?: (projectId: string) => Promise<unknown>;
  /** AI-786: a push to an open PR (first delivery); a clean PR drops its conflict flag. */
  onPullRequestPushed?: (project: Project, repo: string, pr: PullRequest) => Promise<boolean>;
  /**
   * A check finished on these PRs' head (first delivery only): the fix-run dispatcher looks
   * whether required checks failed on an agent PR (AI-443, ADR-0178). Must not throw.
   */
  onCheckCompleted?: (
    project: Project,
    check: Parameters<CiFixRuns["checkCompleted"]>[1],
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
   * AI-1515 (ADR-0763): the deployment store, where a finished run of an `own-workflow` project's
   * own deploy workflow is recorded. Unset: nothing is recorded.
   */
  deployments?: Pick<DeploymentStore, "latestGood" | "recordRun"> | null;
  /** AI-1516: checks a deployment recorded from a run. Never throws. Off when unset. */
  verification?: Pick<VerificationService, "deploymentFinished"> | null;
  /**
   * AI-730 (ADR-0253): PRs no ticket owns. Hourly per project like the PR sweep; a closed PR
   * naming no ticket cancels its owner ticket. Never throws. Off when unset.
   */
  unownedPrs?: Pick<UnownedPullRequests, "maybeSweep" | "closed"> | null;
  now?: () => Date;
}

/** Runs one named step of a delivery, its GitHub calls counted under that name (AI-917). */
export type Step = <T>(name: string, fn: () => Promise<T>) => Promise<T>;

/** The receiver's structured log line (component `github-webhook`). */
export function log(
  severity: "INFO" | "WARNING" | "ERROR",
  message: string,
  fields: Record<string, unknown> = {},
) {
  console.log(JSON.stringify({ severity, message, component: "github-webhook", ...fields }));
}

/** A thrown value as an error message. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
