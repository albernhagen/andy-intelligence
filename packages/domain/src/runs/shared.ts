// Part of the run service (AI-727: split from runs.ts). Constants, types and helpers the run modules share.
import type {
  AgentFileNote,
  QuotaDelta,
  RunUsage,
  ProviderKey,
  QuotaLevel,
  RouteSkip,
  Route,
  NeedsYouCause,
  Run,
  RunExecutor,
  RunContextResponse,
  RunStep,
  WebSearches,
} from "@andy/contracts";
import { PROTECTED_PATH } from "../failure-cause";
import { MAX_RUN_ATTEMPTS } from "../watchdog";
import { TIER_ROUTES } from "../tiers";
import { skippedText, type ResolvedRoute } from "../route-resolver";

/**
 * Steps that can be started. Refine is read-only; build edits, runs checks and opens a PR
 * (ADR-0063). The ticket plan step was removed (AI-769): a build plans read-only first itself.
 */
export const STARTABLE_STEPS = ["refine", "build"] as const satisfies readonly RunStep[];
export type StartableStep = (typeof STARTABLE_STEPS)[number];

/**
 * Refine runs use the `fast` tier's route (Sonnet); build runs are routed by the ticket's tier
 * (`buildRoute`, ADR-0063), from the one tier policy in `tiers.ts`.
 */
export const DEFAULT_ROUTE: Route = TIER_ROUTES.fast;

/** Oldest first, ties by id, so every caller orders runs the same way. */
export function oldestFirst(a: Run, b: Run): number {
  return (a.createdAt ?? "").localeCompare(b.createdAt ?? "") || a.id.localeCompare(b.id);
}

/**
 * The executor's paid helper calls per step on top of the agent (claude-executor.yml): the
 * checks run of sync and fix. Each runs under HELPER_CALL_BUDGET_MICRO_USD on the API key, so a
 * pay_per_use run's agent gets its reservation less these, and its settled cost counts them in
 * full (AI-260). The sandbox check costs nothing: a scripted model answers it (ADR-0703).
 */
export const HELPER_CALLS: Partial<Record<RunStep, number>> = {
  sync: 1,
  fix: 1,
};
export const HELPER_CALL_BUDGET_MICRO_USD = 250_000;
export const helperAllowance = (step: RunStep) =>
  (HELPER_CALLS[step] ?? 0) * HELPER_CALL_BUDGET_MICRO_USD;

/** Caps per step (ADR-0028): agent turns, and the deadline the watchdog (M1.6b) checks. */
export const STEP_LIMITS: Record<StartableStep, { maxTurns: number; timeoutMinutes: number }> = {
  // Above the workflow's own worst case: context 5 + agent 30 + report 5 minutes.
  refine: { maxTurns: 30, timeoutMinutes: 45 },
  // context 5 + agent 60 + publish 10 + report 5 minutes, plus queueing.
  build: { maxTurns: 150, timeoutMinutes: 90 },
};

/**
 * Sync runs (ADR-0083): context 5 + agent job 80 (agent 40, the executor's own checks 30) +
 * publish 10 + report 5 minutes, plus queueing. Fewer turns than a build: merge, resolve, check.
 */
export const SYNC_RUN_LIMITS = { maxTurns: 80, timeoutMinutes: 105 } as const;

/**
 * Fix runs (AI-443, ADR-0178): the same jobs and worst case as a sync run; the turns to read a
 * log, fix and check.
 */
export const FIX_RUN_LIMITS = { maxTurns: 80, timeoutMinutes: 105 } as const;

/** Runs that count against a project's dial: every step but sync (ADR-0083) and fix (ADR-0178). */
export const countsForDial = (r: Run) => r.step !== "sync" && r.step !== "fix";

/** A plan-epic task's caps (ADR-0028), read-only: turns and deadline. */
export const EPIC_TASK_LIMITS = { maxTurns: 40, timeoutMinutes: 45 } as const;

/**
 * The integrator's caps (AI-857, ADR-0352): read-only, one e2e command and its report. Context 5 +
 * agent 30 + report 5 minutes, plus queueing.
 */
export const INTEGRATE_TASK_LIMITS = { maxTurns: 30, timeoutMinutes: 45 } as const;

/**
 * Refine runs per ticket, counting every run that reached the executor (ADR-0028: each one
 * spends subscription quota). A first pass, a re-refine after answers, and one retry.
 */
export const MAX_REFINE_RUNS_PER_TICKET = 3;

/** What a run gets when it asks for its instructions (`RunContextResponse` on the wire). */
export type RunContext = RunContextResponse;

/** The steps that edit a checkout and run the project's checks (AI-670). */
export const EDITING_STEPS: ReadonlySet<RunStep> = new Set<RunStep>(["build", "sync", "fix"]);

/** Who calls back: the cloud executor's verified job (the only executor, ADR-0294). */
export type RunCaller = RunExecutor;

/**
 * What the watchdog did with a run at its deadline. `early`: delivered before the deadline,
 * nothing done (the queue retries later).
 */
export type WatchdogOutcome =
  "unknown" | "early" | "settled" | "healed" | "retried" | "flagged" | "waiting";

/** What a run reports when it ends. Summary and output are untrusted agent text. */
export interface RunResult {
  /** `cancelled`: the executor stopped the task on its own. */
  status: "succeeded" | "failed" | "cancelled";
  summary: string | null;
  /** The step's structured result, if it has one (refine: RefineOutput). Unchecked JSON. */
  output?: unknown;
  tokensIn: number | null;
  tokensOut: number | null;
  costUsd: number | null;
  /** AI-1420: the exact model id the harness says it ran; absent: not reported. */
  model?: string | undefined;
  /** Null or absent: the run's cost is stored as unknown. */
  usage?: RunUsage | null | undefined;
  quotaDelta?: QuotaDelta | null | undefined;
  /** Build: the branch the publish job pushed (also after a failure), if any. */
  branch?: string | null | undefined;
  /** Build: the pull request the publish job opened, if any. */
  pullRequest?: string | null | undefined;
  /** Build: tooling or dependency files the change touches (flagged on the PR). */
  toolingFiles?: string[] | undefined;
  /** Sync: the PR head already contained the default branch, so the agent didn't run. */
  alreadyCurrent?: boolean | undefined;
  /** Sync: the merge commit the publish job pushed, if any. */
  headSha?: string | null | undefined;
  /** A failed run: the executor failed before the agent ran, so the fault is the platform's. */
  platformFailure?: boolean | undefined;
  /** A failed run: the executor's own reason, when it failed the run after the agent (AI-652). */
  executorError?: string | null | undefined;
  /** AI-965: checkout paths the task runner refused an edit on (its record, not the agent's). */
  deniedEdits?: string[] | undefined;
  /** AI-1472: the web searches the task made, from its log; null or absent: not recorded. */
  webSearches?: WebSearches | null | undefined;
  /** AI-701: an eval task's grades from the executor (`TaskEvalGrade`); unchecked JSON. */
  evalGrade?: unknown;
  /** AI-1256: a sampled task's scorer grades (`ScorerGrade[]`); unchecked JSON. */
  scorerGrades?: unknown;
  /** AI-1195: the commit the executor checked out before the agent ran; absent: unknown. */
  startSha?: string | null | undefined;
  /** AI-1189: an Improve task's PRs, by the fix's place in its result (1 to 3). */
  improvePullRequests?: { fix: number; number: number }[] | undefined;
  /** AI-1575: the edits to agent rules files the publish step left out of the pull request. */
  agentFileNotes?: AgentFileNote[] | undefined;
  /** AI-1575: an Improve task's pull request that brings the agent rules files up to date. */
  agentFilesPullRequest?: number | undefined;
}

/** A build's error when it finished with a valid result and no PR (AI-718 reads it). */
export const NO_PULL_REQUEST_ERROR =
  "It finished without opening a pull request (no changes, or the PR couldn't be opened).";

/**
 * How a dispatch refusal's message starts (an executor error, e.g. the GitHub App's hourly limit);
 * Autopilot retries a `start_failed` flag naming it once the limit window passed (AI-924).
 */
export const DISPATCH_FAILED_TEXT = "couldn't start the agent task";

/** How a run's error begins when the executor refused its dispatch (AI-931). */
export const RUN_START_FAILED_TEXT = "starting it failed";

/** How long after a failed dispatch Autopilot starts the task again: GitHub's limit window (AI-924). */
export const START_RETRY_WAIT_MS = 60 * 60_000;

const oneLine = (text: string, max = 300) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * How a build goes back to Up next (AI-654, AI-874): `repeats` tells an earlier run of the same
 * kind, so a ticket goes back once; `reason` is refine's `sentBackReason` (≤ 300 characters).
 */
interface SendBackKind {
  stageReason: string;
  repeats: (r: Pick<Run, "step" | "failure" | "attempt">) => boolean;
  reason: (evidence: string) => string;
  note: (runId: string, evidence: string) => string;
}

/** AI-654: its checks failed on both attempts. */
const CHECKS_TWICE: SendBackKind = {
  stageReason: "Its build failed its checks twice",
  repeats: (r) =>
    r.step === "build" && r.failure?.cause === "checks_failed" && r.attempt >= MAX_RUN_ATTEMPTS,
  reason: (e) => oneLine(`Its build failed its checks twice: ${e}`),
  note: (id, e) =>
    `The build failed its checks on both attempts (${id}): ${e}. Back to Up next, so refine re-reads the ticket with the failure and narrows, splits or corrects it before the next build.`,
};

/** AI-874: the publish step refused a protected path: the ticket's scope, not the platform's. */
const PROTECTED_REFUSAL: SendBackKind = {
  stageReason: "Its build touched a protected path",
  repeats: isProtectedRefusal,
  reason: (e) =>
    oneLine(`Its build was refused for a protected path, which no agent build may change: ${e}`),
  note: (id, e) =>
    `The build was refused for a protected path (${id}): ${e}. Back to Up next, so refine re-reads the ticket and drops those paths from its scope.`,
};

/** The send-back a failed build earns, or null: a protected refusal, else failed checks. */
export function sendBackKind(run: Pick<Run, "step" | "failure">): SendBackKind | null {
  if (run.step !== "build") return null;
  if (isProtectedRefusal(run)) return PROTECTED_REFUSAL;
  return run.failure?.cause === "checks_failed" ? CHECKS_TWICE : null;
}

/** AI-874: a build the publish step refused for a protected path (`path: protected (glob)`). */
export function isProtectedRefusal(run: Pick<Run, "step" | "failure">): boolean {
  return (
    run.step === "build" &&
    run.failure?.cause === "result_rejected" &&
    PROTECTED_PATH.test(run.failure.evidence)
  );
}

export function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "runs", ...fields }));
}

/** The start comment's tail when earlier routes were passed over (AI-238). */
export function skippedNote(resolved: ResolvedRoute): string {
  return resolved.skipped.length > 0 ? `; ${skippedText(resolved.skipped)}` : "";
}

/**
 * Quota-aware route fallback for a dispatched start (AI-261: M10.14): each subscription
 * provider's level as dispatch read it. A start by hand passes none and keeps the resolver's
 * first usable route, as before.
 */
export interface RouteFallback {
  levels: Partial<Record<ProviderKey, QuotaLevel>>;
}

/** What a run keeps of the routes passed over (`Run.routeSkips`). */
export const routeSkips = (resolved: ResolvedRoute): RouteSkip[] =>
  resolved.skipped.map((s) => ({ route: s.route, reason: s.reason.slice(0, 300) }));

/**
 * System causes a new refine or build task replaces, so its start clears them (AI-719); the plan
 * causes are history only (AI-769), cleared the same way.
 */
export const TASK_REPLACED_CAUSES: ReadonlySet<NeedsYouCause> = new Set<NeedsYouCause>([
  "refine_cap",
  "build_cap",
  "start_failed",
  "plan_review",
  "plan_rejected",
  "not_ready",
  // AI-1012: a task now works on a ticket that waited in Ready for review with no PR.
  "review_no_pr",
]);

/** Andy's start waiting for a free agent task slot (AI-899, ADR-0298). */
export interface QueuedStart<S extends QueuedStep = StartableStep> {
  step: S;
  /** When it was queued (ISO): the oldest starts first. */
  at: string;
  /** What the web and MCP show: "Queued: …starts when a slot frees". */
  message: string;
}

/** Andy's start: the task it started, or the start queued for a free slot. */
export type StartOutcome = { run: Run; queued: null } | { run: null; queued: QueuedStart };

/**
 * A start waiting on the ticket (`Ticket.queuedStep`): Andy's refine or build start (AI-899), or
 * the integrator's start on an epic that a cap held (AI-857, ADR-0352).
 */
export type QueuedStep = StartableStep | "integrate" | "preview-check";

/** The integrator's wait reason while a cap holds its start (AI-857). */
export const INTEGRATE_WAIT_REASON = "cap";

/** The queued line, per step (glossary: agent task, integrator). */
export const QUEUED_TEXT: Record<QueuedStep, string> = {
  refine: "Queued: the refine task starts when an agent task slot frees",
  build: "Queued: the build task starts when an agent task slot frees",
  integrate: `Integrator waits: ${INTEGRATE_WAIT_REASON}`,
  "preview-check": "Queued: the preview check starts when an agent task slot frees",
};

/** AI-1365: why a duplicate start ended: it lost the race to an older task, so it is cancelled. */
export const DUPLICATE_START = "another agent task started at the same time";

/** AI-1365: a task's attempt and `retryOf`: the next try of `again`, else a first try. */
export const tryOf = (again?: Pick<Run, "id" | "attempt">) =>
  again ? { attempt: again.attempt + 1, retryOf: again.id } : { attempt: 1, retryOf: null };
