import { z } from "zod";
import { Id, Route, RunStep, TierKey, Timestamp } from "./common";
import { RunCostFields } from "./cost";
import { runInFlightFields } from "./in-flight";
import { runFixFields } from "./ci-fix";
import { runSyncFields } from "./sync";
import { BLOCKER_LIMITS, RunBlocker } from "./blockers";
import { PACKAGE_LIMITS, PackageName } from "./packages";
import { runIdeaFields } from "./ideate";
import { runVerifyFields } from "./verify";
import { runWebSearchFields } from "./web-search";
import { runPreviewCheckFields } from "./preview-check";
import { runFetchHostFields } from "./fetch-host";
import { runRouteFields } from "./routing";
import { runMilestoneFields } from "./review-finding";
import { runEvalFields } from "./task-evals";
import { runScorerFields } from "./scorers";
import { runImproveFields } from "./change-records";
import { runPackagesFields } from "./packages-pr";
import { MergeMode } from "./merge-mode";
import { RunFailure } from "./needs-you";
import { BUILD_LIMITS, BuildPlan, BuildCheck } from "./agent-output";

export const RunStatus = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
export type RunStatus = z.infer<typeof RunStatus>;

export const RunOutcome = z.enum(["merged_clean", "reworked", "reverted", "failed"]);
export type RunOutcome = z.infer<typeof RunOutcome>;

/** Why the gate would not merge a PR (workflow.md §4.5). Recorded on the Run. */
export const GateReason = z.enum([
  "no_verification_output",
  "protected_path",
  "files_incomplete",
  "checks_incomplete",
  "no_required_checks",
  "checks_failed",
  "checks_pending",
  "draft",
  "not_default_branch",
  // A sync run is queued or running for the PR (AI-72, ADR-0083).
  "sync_pending",
  // A spike's PR changes files outside docs/ (AI-99): a deviation for Andy.
  "spike_outside_docs",
  // AI-994: a required check never reported on the head while every other check finished.
  "required_check_missing",
]);

/**
 * Why the merge verdict (ADR-0124, AI-215) holds a PR for Andy, beyond the gate's own reasons.
 * Every unknown fact is its own reason: missing information never counts as clean.
 */
export const MergeWaitReason = z.enum([
  // The project's mode: not set (nothing merges until Andy picks one) or manual. `mode_epic` is
  // history only: the epic mode was removed (AI-769); verdicts stored before still read.
  "mode_not_set",
  "mode_manual",
  "mode_epic",
  // The gate's reasons (checks, vetoes, draft, branch) aren't all clear.
  "gate_not_clean",
  // A kept-kind path (every mode) or, in low-risk, a high-risk path.
  "kept_path",
  "high_risk_path",
  "files_incomplete",
  "labels_unknown",
  "accepted_label",
  // No longer given (AI-607, ADR-0222: a PR need not contain the latest main); kept so stored
  // verdicts still parse.
  "behind_default_branch",
  "up_to_date_unknown",
  // AI-607 (ADR-0222): GitHub reports a conflict with the default branch; the queue syncs it.
  "conflicts_with_default_branch",
  "review_findings_unknown",
  "open_review_findings",
  "not_ready_for_review",
  // A required check failed on the default branch's head (AI-382, ADR-0154): main is red.
  "main_red",
  // The default branch's checks couldn't be read: never counted as green.
  "main_checks_unknown",
  // AI-992 (ADR-0485): a PR no ticket names, outside what merges on its own (ADR-0116: only
  // Dependabot's npm patch and minor class, every commit its author's own). Andy's merge.
  "bot_merge_class",
]);
export type MergeWaitReason = z.infer<typeof MergeWaitReason>;
export type GateReason = z.infer<typeof GateReason>;

/** ADR-0040's run metrics; kept current by the gate and completed when the PR closes. */
export const RunMetrics = z.object({
  /** False once a required non-review check failed; null until the PR closes without one. */
  ciGreenFirstTry: z.boolean().nullable(),
  /** Review checks that failed, as "name@headSha", once each. */
  reviewFailures: z.array(z.string().max(300)).max(50),
  /** `reviewFailures.length` when the PR closed; null before. */
  reviewBlockers: z.number().int().nonnegative().nullable(),
  /** Commits on the PR not made by a bot; null before close or when they couldn't be read. */
  andyCommits: z.number().int().nonnegative().nullable(),
  /** Moves of the ticket from review back to In progress since the run began; null before close. */
  reworks: z.number().int().nonnegative().nullable(),
  /** The run's own cost, copied at close; an estimate on a subscription (`costIsEstimate`). */
  costEstimateUsd: z.number().nonnegative().nullable(),
});
export type RunMetrics = z.infer<typeof RunMetrics>;

/** Caps on run text (ADR-0028). */
export const RUN_PROMPT_MAX = 100_000;
export const RUN_SUMMARY_MAX = 20_000;

export const RunLinks = z.object({
  executorRun: z.url().optional(),
  pullRequest: z.url().optional(),
});

/**
 * Who the run must prove to be when it calls back (§9 agent callback auth), set at dispatch:
 * the repo it runs in, the executor definition it must run (e.g. a CI workflow ref) and the
 * code host's ID for the run.
 */
export const RunExecutor = z.object({
  repo: z.string().min(1),
  ref: z.string().min(1),
  externalId: z.string().min(1),
});
export type RunExecutor = z.infer<typeof RunExecutor>;

export const Run = z.object({
  id: Id,
  projectId: Id,
  ticketId: Id.nullable(),
  step: RunStep,
  route: Route,
  tier: TierKey.nullable(),
  status: RunStatus,
  startedAt: Timestamp.nullable(),
  endedAt: Timestamp.nullable(),
  tokensIn: z.number().int().nonnegative().nullable(),
  tokensOut: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  costIsEstimate: z.boolean(),
  quotaSnapshot: z.record(z.string(), z.unknown()).nullable(),
  links: RunLinks,
  outcome: RunOutcome.nullable(),
  wouldAutoMerge: z.boolean().nullable(),
  // Added in M1.6a: Claude Code executor (defaults keep older documents readable).
  createdAt: Timestamp.nullable().default(null),
  /** When the run must have reported by; the watchdog (M1.6b) checks it then. */
  deadline: Timestamp.nullable().default(null),
  /** The instructions the run gets (ticket snapshot inside; untrusted text). */
  prompt: z.string().max(RUN_PROMPT_MAX).nullable().default(null),
  maxTurns: z.number().int().positive().nullable().default(null),
  /** The agent's report, capped. Untrusted text. */
  summary: z.string().max(RUN_SUMMARY_MAX).nullable().default(null),
  /** Why the run failed to start or finish, for Andy. */
  error: z.string().max(2000).nullable().default(null),
  /** A failed run's cause and evidence line (AI-653); null otherwise and on older runs. */
  failure: RunFailure.nullable().default(null),
  /**
   * The blockers the task's result listed (AI-669, ADR-0241), whatever its status; empty when
   * none and on older runs. Untrusted agent text, plain text only.
   */
  blockers: z.array(RunBlocker).max(BLOCKER_LIMITS.max).default([]),
  /**
   * A chat turn that ended on its output cap (`max_tokens`, AI-676): true or false for chat
   * turns that finished; null for other steps and older turns.
   */
  stoppedAtCap: z.boolean().nullable().default(null),
  executor: RunExecutor.nullable().default(null),
  /**
   * AI-1495: since when its agent job waits for a machine to run on: set at dispatch, cleared once
   * a check sees the job started. Null: it started, nothing checks it, or an older run.
   */
  runnerWaitSince: Timestamp.nullable().default(null),
  /**
   * AI-1495: set when a job that never left the queue was given up and the run dispatched again
   * (at most once per run): when, and the job it replaced, whose late report changes nothing.
   */
  runnerRestart: z.object({ at: Timestamp, replaced: RunExecutor }).nullable().default(null),
  // Added in M1.6b: Claude Code executor: watchdog + retry.
  /** 1 for a run Andy started; 2 for its automatic retry (at most one, ADR-0028). */
  attempt: z.number().int().positive().default(1),
  /** The run this one retries; null for a first attempt. */
  retryOf: Id.nullable().default(null),
  // Added in M1.8a: Build run (ADR-0063).
  /** A build run's plan, from its checked result. Untrusted agent text. */
  plan: BuildPlan.nullable().default(null),
  /** The branch a build run pushed (kept after a failure, for Andy to inspect). */
  branch: z.string().max(200).nullable().default(null),
  /** Tooling or dependency files the build's change touches, flagged on its PR (ADR-0063). */
  toolingFiles: z.array(z.string().max(300)).max(50).default([]),
  /**
   * AI-386: packages a build stopped for because its repo lacks them. AI-1435: a packages PR adds
   * them (`packagesRequest`); without one the ticket is flagged Needs-you with them.
   */
  neededPackages: z.array(PackageName).max(PACKAGE_LIMITS.maxPackages).default([]),
  /** When the run's one repo token was issued to its publish job; null until then. */
  pushGrantedAt: Timestamp.nullable().default(null),
  // Added in M1.8b: Gate and auto-merge.
  /** A build's own checks, from its result; the gate vetoes when empty or without output. */
  verification: z.array(BuildCheck).max(BUILD_LIMITS.maxChecks).default([]),
  /** Empty when `wouldAutoMerge` is true or the gate hasn't run. */
  gateReasons: z.array(GateReason).max(GateReason.options.length).default([]),
  /** Changed paths the gate found protected, capped. */
  protectedFiles: z.array(z.string().max(300)).max(50).default([]),
  /** A spike's changed paths outside `docs/` (AI-99), capped; empty for other types. */
  outsideDocs: z.array(z.string().max(300)).max(50).default([]),
  /** When the gate flagged the ticket for a protected path or missing output; flags once. */
  gateFlaggedAt: Timestamp.nullable().default(null),
  /** AI-854: the last touches check of the PR's changed files; null before the first one. */
  touchesCheck: z.enum(["ok", "outside", "unavailable"]).nullable().default(null),
  /** Changed paths outside the run's touches, capped. Never holds the merge. */
  touchesOutside: z.array(z.string().max(300)).max(50).default([]),
  /** The head commit of the last merge attempt, set before the call: one attempt per head. */
  mergeAttemptedSha: z.string().max(64).nullable().default(null),
  /** Why the merge call failed. */
  mergeError: z.string().max(2000).nullable().default(null),
  // Added in AI-215: Merge modes (ADR-0124): the mode the gate applied and its verdict.
  mergeMode: MergeMode.nullable().default(null),
  mergeVerdict: z.enum(["merge", "wait"]).nullable().default(null),
  verdictReasons: z.array(MergeWaitReason).max(MergeWaitReason.options.length).default([]),
  metrics: RunMetrics.nullable().default(null),
  // Feature field fragments (AI-1207): one per line, sorted by name; a new feature adds its own line.
  ...RunCostFields,
  ...runEvalFields,
  ...runFetchHostFields,
  ...runFixFields,
  ...runIdeaFields,
  ...runImproveFields,
  ...runInFlightFields,
  ...runMilestoneFields,
  ...runPackagesFields,
  ...runPreviewCheckFields,
  ...runRouteFields,
  ...runScorerFields,
  ...runSyncFields,
  ...runVerifyFields,
  ...runWebSearchFields,
});
export type Run = z.infer<typeof Run>;
