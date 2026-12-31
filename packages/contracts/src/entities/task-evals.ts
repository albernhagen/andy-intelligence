import { z } from "zod";
import { CheckCommands } from "./check-commands";
import { Effort, Id, ProviderKey, Size, TicketType, Timestamp } from "./common";

/**
 * Task evals (AI-700, ADR-0245): a small fixed set of past tickets replayed through the real
 * agent tool (the executor, its sandbox and the project's checks) at the commit each started
 * from, on the subscription only. One case per file in `platform/evals/tasks/` on the platform
 * repo's default branch; the control plane reads them when Andy starts a run. Case text is
 * reviewed repo data, but the ticket inside is handed to the agent as untrusted data, as any
 * ticket is. Every field is capped (ADR-0028).
 */

export const TASK_EVAL_LIMITS = {
  /**
   * Cases one run takes at most (Andy, Dec 9: "tiny, subscription only"). AI-1136: every case, so
   * main and weekly runs score them all (3 build, 1 refine, 1 fix, 4 short read-only reviews); a
   * PR run takes only the cases whose procedure the PR changed.
   */
  casesPerRun: 9,
  /** Case files the control plane reads from the platform repo at most. */
  caseFiles: 20,
  /** Bytes one case file may hold. */
  caseBytes: 40_000,
  /** Runs the list returns at most. */
  listed: 20,
  title: 300,
  body: 20_000,
  criteria: 20,
  criterion: 1000,
  hiddenTests: 20,
  path: 300,
  failedChecks: 8,
  checkLog: 8000,
  summary: 2000,
  reason: 500,
  /** AI-1450: after this long, a run with cases waiting for a task slot and none running ends. */
  slotWaitMs: 24 * 60 * 60_000,
  /** AI-884: PRs one run holds to start after it ends, at most. */
  waitingPullRequests: 5,
  /** AI-884: runs one PR may start on its own in 24 hours, at most (ADR-0191 spend cap). */
  prRunsPerDay: 3,
  /** AI-944: active cases kept per project; the oldest retires when a newer one is accepted. */
  activeCasesPerProject: 20,
  /** AI-944: cases (candidates, active, dropped, retired) the list returns at most. */
  casesListed: 50,
  /** AI-944: a project's active cases one read returns at most (the cap plus room). */
  activeCaseReads: 100,
  /** AI-1193: configurations one comparison takes at most. */
  configurations: 4,
  /** AI-1193: agent tasks one comparison runs at most, cases times configurations (ADR-0191). */
  comparisonTasks: 10,
  /** AI-1193: a configuration's name, at most. */
  configurationName: 40,
  /** AI-1136: a review case's diff, in characters. */
  reviewDiff: 20_000,
  /** AI-1136: a review case's expectations. */
  reviewChecks: 8,
  /** AI-1136: words one review expectation may list as `mentions`. */
  reviewMentions: 12,
} as const;

/**
 * The steps a case can replay: the editing build and fix, and refine (ADR-0245); AI-1136: a PR
 * review, by the adversarial or security review procedure, on a past PR's diff (read-only).
 */
export const TaskEvalStep = z.enum(["build", "refine", "fix", "review"]);
export type TaskEvalStep = z.infer<typeof TaskEvalStep>;

/** AI-1136: the review agents a review case replays; each has its own procedure and schema. */
export const TaskEvalReviewAgent = z.enum(["adversarial-review", "security-review"]);
export type TaskEvalReviewAgent = z.infer<typeof TaskEvalReviewAgent>;

/**
 * AI-1136: one thing a review case expects of the review's findings (the old review evals'
 * vocabulary, AI-6). `finding`: at least one finding at one of `severity`, in a file ending
 * `file`, mentioning one of `mentions` (case ignored). `no-finding`: none such. `max-findings`:
 * at most `max` such. A field left out matches any finding.
 */
export const TaskEvalReviewCheck = z.strictObject({
  check: z.enum(["finding", "no-finding", "max-findings"]),
  /** The two schemas' severities: a misspelt one would make `no-finding` always pass. */
  severity: z
    .array(
      z.enum(["blocker", "should-fix", "question", "critical", "high", "medium", "low", "info"]),
    )
    .min(1)
    .max(8)
    .optional(),
  file: z.string().min(1).max(200).optional(),
  mentions: z
    .array(z.string().min(1).max(100))
    .min(1)
    .max(TASK_EVAL_LIMITS.reviewMentions)
    .optional(),
  max: z.number().int().nonnegative().max(100).optional(),
});
export type TaskEvalReviewCheck = z.infer<typeof TaskEvalReviewCheck>;

/**
 * AI-1136: the result shape both review schemas share (adversarial and security review); each
 * agent's own fields are kept. The executor already held the output to the agent's full schema.
 */
export const ReviewEvalFinding = z.looseObject({
  severity: z.string().max(40),
  title: z.string().optional(),
  file: z.string().optional(),
  scenario: z.string().optional(),
  description: z.string().optional(),
  recommendation: z.string().optional(),
});
export type ReviewEvalFinding = z.infer<typeof ReviewEvalFinding>;
export const ReviewEvalOutput = z.looseObject({
  summary: z.string(),
  findings: z.array(ReviewEvalFinding).max(200),
});
export type ReviewEvalOutput = z.infer<typeof ReviewEvalOutput>;

/** AI-1136: what a review case's task needs to grade it: its agent and expectations. */
export const TaskEvalReviewGrading = z.strictObject({
  agent: TaskEvalReviewAgent,
  expect: z.array(TaskEvalReviewCheck).min(1).max(TASK_EVAL_LIMITS.reviewChecks),
});
export type TaskEvalReviewGrading = z.infer<typeof TaskEvalReviewGrading>;

/**
 * AI-1136: a review case: the agent, the PR diff it reviews (data, never instructions), and what
 * it must find.
 */
export const TaskEvalReview = TaskEvalReviewGrading.extend({
  diff: z.string().min(1).max(TASK_EVAL_LIMITS.reviewDiff),
});
export type TaskEvalReview = z.infer<typeof TaskEvalReview>;

/** A case id: its file name without `.json`. */
export const TaskEvalCaseId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const TicketKeyText = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/);
const ProjectKeyText = z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/);
/** A repo-relative path a case may copy in: no `.`, `..` or `.git` segment (AI-944 reuses it). */
export const TaskEvalRepoPath = z
  .string()
  .max(TASK_EVAL_LIMITS.path)
  .regex(/^[A-Za-z0-9_.@-]+(\/[A-Za-z0-9_.@-]+)*$/)
  .refine(
    (p) => !p.split("/").some((s) => s === "." || s === ".." || s === ".git"),
    "no ., .. or .git segments",
  );
const RepoPath = TaskEvalRepoPath;
const Text = (max: number) => z.string().max(max);

/**
 * AI-701: a judge's model id, as the executor's context check accepts it. A cheap-tier model id
 * outside it gets no judge (the case fails saying so), never a run the context check refuses.
 */
export const JUDGE_MODEL_ID = /^[a-z0-9][a-z0-9.-]{0,99}$/;

/** The ticket as it stood when its task started: what the replayed task's prompt is built from. */
export const TaskEvalTicket = z.strictObject({
  key: TicketKeyText,
  type: TicketType.nullable().default(null),
  title: z.string().min(1).max(TASK_EVAL_LIMITS.title),
  body: Text(TASK_EVAL_LIMITS.body).default(""),
  acceptanceCriteria: z
    .array(Text(TASK_EVAL_LIMITS.criterion))
    .max(TASK_EVAL_LIMITS.criteria)
    .default([]),
  assumptions: z.array(Text(TASK_EVAL_LIMITS.criterion)).max(TASK_EVAL_LIMITS.criteria).default([]),
  outOfScope: z.array(Text(300).min(1)).max(20).default([]),
  touches: z.array(Text(300).min(1)).max(20).default([]),
  size: Size.nullable().default(null),
});
export type TaskEvalTicket = z.infer<typeof TaskEvalTicket>;

/** A fix case: the PR head whose checks were red, and the checks that failed with their logs. */
export const TaskEvalFix = z.strictObject({
  pullRequest: z.number().int().positive(),
  branch: z.string().regex(/^[A-Za-z0-9._/-]{1,200}$/),
  failedChecks: z
    .array(
      z.strictObject({
        name: z.string().min(1).max(200),
        log: Text(TASK_EVAL_LIMITS.checkLog).default(""),
      }),
    )
    .min(1)
    .max(TASK_EVAL_LIMITS.failedChecks),
});
export type TaskEvalFix = z.infer<typeof TaskEvalFix>;

/** One case file (`platform/evals/tasks/<id>.json`). */
export const TaskEvalCase = z
  .strictObject({
    id: TaskEvalCaseId,
    step: TaskEvalStep,
    /** The project whose repo, checks and routing the case runs with, by key (e.g. "MEDI"). */
    project: ProjectKeyText,
    /** Why this case is in the set: what it tests. */
    why: z.string().min(1).max(TASK_EVAL_LIMITS.reason),
    /** The commit the task starts from; for a fix, the red PR head. Public history only. */
    baseSha: Sha,
    /** The known-good outcome: the merged (or next green) commit the graders compare with. */
    knownGoodSha: Sha,
    ticket: TaskEvalTicket,
    /** Test files from `knownGoodSha` the graders copy in after the agent stops (AI-701). */
    hiddenTests: z.array(RepoPath).max(TASK_EVAL_LIMITS.hiddenTests).default([]),
    fix: TaskEvalFix.nullable().default(null),
    /**
     * AI-1154 (ADR-0482): the check commands a build or fix case runs, in place of its project's:
     * the agent is told them and the graders run them. Scoped to what the case changes, so an
     * old commit's checks that today's sandbox can't run (temp git repos, unreadable kept files)
     * don't fail good work, and the task spends less time on checks. Null: the project's.
     */
    checks: CheckCommands.min(1).nullable().default(null),
    /**
     * A refine case: the acceptance criteria of the ticket as Andy approved it. The judge checks
     * the refined ticket covers each and adds none out of scope (AI-701).
     */
    expect: z
      .strictObject({
        acceptanceCriteria: z
          .array(Text(TASK_EVAL_LIMITS.criterion).min(1))
          .min(1)
          .max(TASK_EVAL_LIMITS.criteria),
      })
      .nullable()
      .default(null),
    /**
     * AI-1136: a review case: the review agent, the past PR's diff it reviews, and the findings it
     * must (or must not) report. The working tree is `baseSha`, a commit on the default branch.
     */
    review: TaskEvalReview.nullable().default(null),
  })
  .refine((c) => (c.step === "fix") === (c.fix !== null), {
    message: "a fix case has `fix`; other cases don't",
    path: ["fix"],
  })
  .refine((c) => (c.step === "refine") === (c.expect !== null), {
    message: "a refine case has `expect` (the approved criteria); other cases don't",
    path: ["expect"],
  })
  .refine((c) => c.step !== "refine" || c.checks === null, {
    message: "a refine case runs no checks",
    path: ["checks"],
  })
  .refine((c) => (c.step === "review") === (c.review !== null), {
    message: "a review case has `review`; other cases don't",
    path: ["review"],
  })
  .refine((c) => c.step !== "review" || (c.checks === null && c.hiddenTests.length === 0), {
    message: "a review case runs no checks and copies no tests",
    path: ["checks"],
  });
export type TaskEvalCase = z.infer<typeof TaskEvalCase>;

/** What an eval task carries on its run: its eval run, case and starting commit. */
export const RunEvalCase = z.object({
  evalRunId: Id,
  caseId: TaskEvalCaseId,
  baseSha: Sha,
  ticketKey: TicketKeyText,
  ticketTitle: z.string().min(1).max(TASK_EVAL_LIMITS.title),
  /** A fix case's PR and branch, for the run's context; null otherwise. */
  pullRequest: z.number().int().positive().nullable().default(null),
  branch: z.string().max(200).nullable().default(null),
  /** AI-701: the graders' inputs. The known-good commit the hidden tests are copied from. */
  knownGoodSha: Sha.nullable().default(null),
  hiddenTests: z.array(RepoPath).max(TASK_EVAL_LIMITS.hiddenTests).default([]),
  /** The criteria the judge marks met or not: the ticket's (build), the approved ones (refine). */
  criteria: z.array(Text(TASK_EVAL_LIMITS.criterion)).max(TASK_EVAL_LIMITS.criteria).default([]),
  /** AI-1154: the case's own check commands, in place of the project's; null: the project's. */
  checks: CheckCommands.nullable().default(null),
  /** The judge's model: the project's cheap tier on the subscription; null: no judge. */
  judgeModel: z.string().regex(JUDGE_MODEL_ID).nullable().default(null),
  /**
   * AI-883 (ADR-0389): the platform commit whose step procedure and result schema the task reads,
   * a branch run's branch tip; null: the control plane's own (AI-729), as on a main run.
   */
  procedureSha: Sha.nullable().default(null),
  /** AI-1136: a review case's agent and expectations, graded on its findings; null otherwise. */
  review: TaskEvalReviewGrading.nullable().default(null),
});
export type RunEvalCase = z.infer<typeof RunEvalCase>;

/**
 * AI-701: what the executor's graders found after an eval task. `checks`: the project's checks
 * run with the hidden tests copied in (build, fix), naming the first that failed. `criteria`: the
 * judge's mark per criterion, in order (build, refine). Null where a grader didn't apply or run;
 * `problem` says why a grader that should have run didn't.
 */
export const TaskEvalGrade = z.object({
  checks: z
    .object({
      passed: z.boolean(),
      failedCheck: z.string().max(200).nullable(),
      problem: z.string().max(TASK_EVAL_LIMITS.reason).nullable(),
    })
    .nullable(),
  criteria: z
    .array(z.object({ met: z.boolean(), why: z.string().max(TASK_EVAL_LIMITS.reason) }))
    .max(TASK_EVAL_LIMITS.criteria)
    .nullable(),
  problem: z.string().max(TASK_EVAL_LIMITS.reason).nullable(),
  /**
   * AI-1136: a review case's findings against its expectations, graded by the control plane when
   * the task reports: each expectation it failed, in order. Null for other steps.
   */
  findings: z
    .object({
      passed: z.boolean(),
      failures: z.array(z.string().max(TASK_EVAL_LIMITS.reason)).max(TASK_EVAL_LIMITS.reviewChecks),
    })
    .nullish(),
});
export type TaskEvalGrade = z.infer<typeof TaskEvalGrade>;

/** Fields on Run (ADR-0245): set only on eval tasks, which never touch a ticket or open a PR. */
export const runEvalFields = {
  evalCase: RunEvalCase.nullable().default(null),
  /** AI-701: the graders' findings, from the task's report. */
  evalGrade: TaskEvalGrade.nullable().default(null),
  /**
   * AI-1195 (ADR-0530): the commit the task's checkout started from, as the executor reported it;
   * null when it reported none (older tasks, and executors that don't send it yet). A fix task's
   * starting commit is its red PR head (`fixRun.headSha`) instead. Set on any step, not only evals.
   */
  startSha: Sha.nullable().default(null),
};

export const TaskEvalCaseState = z.enum(["waiting", "running", "passed", "failed", "skipped"]);
export type TaskEvalCaseState = z.infer<typeof TaskEvalCaseState>;

/**
 * One case's result in a run. `passed`: the task finished without a failure, a cap or a blocker,
 * and every grader that applies passed (AI-701). Numbers are null until the task ends, and when
 * it reported none.
 */
export const TaskEvalCaseResult = z.object({
  caseId: TaskEvalCaseId,
  step: TaskEvalStep,
  project: ProjectKeyText,
  ticketKey: TicketKeyText,
  state: TaskEvalCaseState,
  runId: Id.nullable(),
  /** The project's id, once its task started (the agent task page's path). */
  projectId: Id.nullable(),
  /**
   * The route's model (`route.model`, a family name such as `opus`), once started. The baseline
   * key matches on it (`routeKey`), so a new version is still compared with the one before.
   */
  model: z.string().max(100).nullable(),
  /** AI-1422: the exact version the task ran (`Run.modelVersion`), once it ended. */
  modelVersion: z.string().max(100).nullable().default(null),
  effort: z.string().max(20).nullable(),
  /** At API prices: the subscription spends no money (`costIsEstimate`). */
  costUsd: z.number().nonnegative().nullable(),
  turns: z.number().int().nonnegative().nullable(),
  /** It ended on its turn or time limit. */
  capped: z.boolean().nullable(),
  /** It reported at least one blocker (ADR-0241). */
  blocked: z.boolean().nullable(),
  /** A failed task's cause (`FailureCause`), as the run records it. */
  failureCause: z.string().max(40).nullable(),
  /** Why it was skipped, failed to start, or failed; plain text. */
  reason: z.string().max(TASK_EVAL_LIMITS.reason).nullable(),
  /** AI-701: the first project check that failed after the hidden tests were copied in. */
  failedCheck: z.string().max(200).nullable().default(null),
  /** AI-701: the judge's count of criteria met, of the total; null where no judge ran. */
  criteriaMet: z.number().int().nonnegative().nullable().default(null),
  criteriaTotal: z.number().int().nonnegative().nullable().default(null),
  /** AI-1193: a comparison's configuration this case ran under, by name; null: not a comparison. */
  configuration: z.string().max(TASK_EVAL_LIMITS.configurationName).nullable().default(null),
  /** AI-1193: the task's wall time in seconds, once it ended; null when it reported none. */
  seconds: z.number().nonnegative().nullable().default(null),
});
export type TaskEvalCaseResult = z.infer<typeof TaskEvalCaseResult>;

export const TaskEvalRunStatus = z.enum(["running", "finished", "stopped"]);
export type TaskEvalRunStatus = z.infer<typeof TaskEvalRunStatus>;

/**
 * AI-701: a finished run against its baseline, the last finished run of the same cases on the
 * same models and effort levels (`routeKey`). AI-882: the baseline is always a main run (a run on
 * main's harness, or a passed PR run whose PR merged), for main and PR runs alike. `no_baseline`:
 * no such main run yet. Cost per completed case: all cases' cost over the cases passed (null
 * when none passed).
 */
export const TaskEvalVerdict = z.object({
  state: z.enum(["passed", "failed", "no_baseline"]),
  passRate: z.number().min(0).max(100),
  costPerCompletedUsd: z.number().nonnegative().nullable(),
  baselineRunId: Id.nullable(),
  baselinePassRate: z.number().min(0).max(100).nullable(),
  baselineCostPerCompletedUsd: z.number().nonnegative().nullable(),
  reasons: z.array(z.string().max(TASK_EVAL_LIMITS.reason)).max(4),
});
export type TaskEvalVerdict = z.infer<typeof TaskEvalVerdict>;
/**
 * AI-1193: one step's route in a comparison configuration, always on Claude Code. `provider`
 * defaults to the subscription; a per-use one (`claude-api`) is refused when the comparison
 * starts. `model`: an alias or id as the executor's context check accepts it. `effort` null: the
 * model's own default.
 */
export const TaskEvalStepRoute = z.strictObject({
  provider: ProviderKey.default("claude-sub"),
  model: z.string().regex(JUDGE_MODEL_ID),
  effort: Effort.nullable().default(null),
});
export type TaskEvalStepRoute = z.infer<typeof TaskEvalStepRoute>;

/**
 * AI-1193: a named model and effort choice per step, stored on the comparison run it ran in. A
 * step left null runs on its project's own route, as a normal eval run does.
 */
export const TaskEvalConfiguration = z.strictObject({
  name: z
    .string()
    .max(TASK_EVAL_LIMITS.configurationName)
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/, "letters, digits, space, . _ -"),
  build: TaskEvalStepRoute.nullable().default(null),
  refine: TaskEvalStepRoute.nullable().default(null),
  fix: TaskEvalStepRoute.nullable().default(null),
  /** AI-1136: review cases' route; null: the project's `review` route. */
  review: TaskEvalStepRoute.nullable().default(null),
});
export type TaskEvalConfiguration = z.infer<typeof TaskEvalConfiguration>;

/**
 * AI-1193: one configuration's figures in a comparison, set when it ends. `passRate` is over the
 * cases that ran; `skipped` counts those that never did (AI-1450); `costPerPassedUsd` is all its
 * cases' cost over those passed (null when none passed); `seconds` adds up its tasks' wall times.
 */
export const TaskEvalConfigurationScore = z.object({
  name: z.string().max(TASK_EVAL_LIMITS.configurationName),
  cases: z.number().int().nonnegative(),
  passed: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  passRate: z.number().min(0).max(100).nullable(),
  costPerPassedUsd: z.number().nonnegative().nullable(),
  seconds: z.number().nonnegative(),
});
export type TaskEvalConfigurationScore = z.infer<typeof TaskEvalConfigurationScore>;

/** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
const Actor = z.string().min(1).max(200);

/**
 * One eval run (ADR-0245): its cases run one at a time, on the subscription only. `stopped`: the
 * quota reserve was reached, or no task slot came free in a day (AI-1450), and the cases not
 * started are `skipped` with the reason.
 */
export const TaskEvalRun = z.object({
  id: Id,
  status: TaskEvalRunStatus,
  startedBy: Actor,
  /** Why it started: Andy's start, or a model alias moving (AI-703). */
  trigger: z.string().max(TASK_EVAL_LIMITS.reason),
  /** At most `casesPerRun` cases; a comparison runs each once per configuration (AI-1193). */
  cases: z.array(TaskEvalCaseResult).min(1).max(TASK_EVAL_LIMITS.comparisonTasks),
  stopReason: z.string().max(TASK_EVAL_LIMITS.reason).nullable(),
  /** AI-701: the cases with their models and effort levels, set when the run ends; the baseline key. */
  routeKey: z.string().max(2000).nullable().default(null),
  /** AI-701: set when the run finishes; null while it runs, and on a stopped run. */
  verdict: TaskEvalVerdict.nullable().default(null),
  /**
   * AI-882: the platform repo commit the run's agent tool and procedures ran with, read when it
   * starts; a PR run's is its PR head. Null on runs from before AI-882, and when the code host
   * couldn't say.
   */
  harnessSha: Sha.nullable().default(null),
  /** AI-882: a PR run's pull request on the platform repo; null: a main run. */
  pullRequest: z.number().int().positive().nullable().default(null),
  /**
   * AI-882: when a PR run's PR merged into main at the commit the run tested, set even while the
   * run still goes. From then, once its verdict passed, it counts as a main run for the baseline;
   * a failed run never does. Null on main runs and on PR runs not merged.
   */
  mergedAt: Timestamp.nullable().default(null),
  /**
   * AI-883 (ADR-0389): a branch run's branch on the platform repo, whose procedures its cases ran
   * with (`harnessSha` is that branch's tip when it started). Null: a main or PR run. A branch run
   * is never main's baseline.
   */
  branch: z.string().max(200).nullable().default(null),
  /**
   * AI-884: platform PRs that changed harness files while this run was in flight, oldest first.
   * When it ends, the first still open, ready and changing harness files starts a run on its
   * newest head; the rest move to that run.
   */
  waitingPullRequests: z
    .array(z.number().int().positive())
    .max(TASK_EVAL_LIMITS.waitingPullRequests)
    .default([]),
  /**
   * AI-884: false when a PR run read none of the PR's changed files from its head (it reads only
   * `platform/procedures/**` there), so it measured main's harness. Such a run never becomes
   * main's baseline. True for every other run.
   */
  testsChange: z.boolean().default(true),
  /**
   * AI-1163: a weekly run on main, started by the Monday model refresh or the hourly repair pass
   * once a week has passed since the last one. A skipped week is a stopped weekly run whose
   * `stopReason` says why. False for every other run.
   */
  weekly: z.boolean().default(false),
  /**
   * AI-1193: a comparison's configurations, each case running once under each. Empty: not a
   * comparison. A comparison gets no verdict and is never main's baseline or a PR's check.
   */
  configurations: z.array(TaskEvalConfiguration).max(TASK_EVAL_LIMITS.configurations).default([]),
  /** AI-1193: a comparison's figures per configuration, set when it ends; null otherwise. */
  comparison: z
    .array(TaskEvalConfigurationScore)
    .max(TASK_EVAL_LIMITS.configurations)
    .nullable()
    .default(null),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  endedAt: Timestamp.nullable(),
});
export type TaskEvalRun = z.infer<typeof TaskEvalRun>;

/**
 * AI-883: a branch name on the platform repo itself. No `owner:branch` (a fork's), no `refs/`
 * prefix, no `..`, `//`, trailing `/` or `.lock`: git's own rules, narrowed.
 */
export const TaskEvalBranch = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "a branch name: letters, digits, . _ / -")
  .refine(
    (b) => !b.startsWith("refs/") && !/\.\.|\/\/|\/$|\.lock$|\/\./.test(b),
    "not a branch name git accepts",
  );

/**
 * `POST /api/task-evals`: start a run; `cases` picks some by id (empty: all, up to the cap).
 * AI-883: `branch` names a branch of the platform repo whose procedures the cases run with; the
 * cases still come from the default branch. Absent: main's procedures.
 * AI-1193: `configurations` (two or more) makes it a comparison: every chosen case runs once
 * under each, at most `comparisonTasks` tasks. Absent or empty: a normal run.
 */
export const StartTaskEvalsRequest = z.strictObject({
  cases: z.array(TaskEvalCaseId).max(TASK_EVAL_LIMITS.casesPerRun).default([]),
  branch: TaskEvalBranch.optional(),
  configurations: z.array(TaskEvalConfiguration).max(TASK_EVAL_LIMITS.configurations).optional(),
});
export type StartTaskEvalsRequest = z.infer<typeof StartTaskEvalsRequest>;

/**
 * AI-944: where a recorded case stands. `candidate`: recorded, waiting for Autopilot to accept
 * it. `active`: accepted, in the project's set (at most `activeCasesPerProject`). `dropped`: its
 * replay check couldn't show the failure at the base commit (`stateReason` says why). `retired`:
 * a newer accepted case took its place.
 */
export const TaskEvalCandidateState = z.enum(["candidate", "active", "dropped", "retired"]);
export type TaskEvalCandidateState = z.infer<typeof TaskEvalCandidateState>;

/**
 * AI-944: an eval case recorded from a fixed failure. When a PR linked to a ticket merges into
 * its repo's default branch and the ticket had a failed build or a fix task, the platform records
 * the PR's base commit, the merge commit (known good) and the test files the PR changed (the
 * hidden tests). One per ticket: `id` is `<projectId>_<ticketKey>`. Replays as a build.
 *
 * AI-1195 (ADR-0530): Andy can also add a past agent task (build, refine or fix) as a case
 * (`source: agent_task`): pinned to the commit the task started from (`baseSha`), with that
 * task's step and id, no known-good commit and no hidden tests. It is active at once, counted in
 * the same per-project cap. One per task: `id` is `<projectId>_task_<runId>`.
 */
export const TaskEvalCandidate = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{1,140}$/),
  projectId: Id,
  project: ProjectKeyText,
  ticketKey: TicketKeyText,
  ticketTitle: z.string().min(1).max(TASK_EVAL_LIMITS.title),
  /** AI-1195: where the case came from: a fixed failure at merge, or a past agent task Andy added. */
  source: z.enum(["fixed_failure", "agent_task"]).default("fixed_failure"),
  /** AI-1195: the step the case replays; a fixed failure replays as a build. */
  step: TaskEvalStep.default("build"),
  /** AI-1195: the agent task an `agent_task` case came from; null for a fixed failure. */
  runId: Id.nullable().default(null),
  /** What failed before the fix: a build task, or a fix task had to run; null for an `agent_task`. */
  failure: z.enum(["build_failed", "fix_task"]).nullable(),
  repo: z.string().min(1).max(200),
  /** The merged PR; an `agent_task`'s PR when it had one (its fix task's), else null. */
  pullRequest: z.number().int().positive().nullable(),
  /** The commit the merged PR started from; an `agent_task`: the commit the task started from. */
  baseSha: Sha,
  /** The merge commit on the default branch; null for an `agent_task`. */
  knownGoodSha: Sha.nullable(),
  /** Test files the merged PR added or changed, read from `knownGoodSha`. */
  hiddenTests: z.array(RepoPath).max(TASK_EVAL_LIMITS.hiddenTests),
  state: TaskEvalCandidateState,
  /** Why it was dropped or retired; null otherwise. Plain text. */
  stateReason: z.string().max(TASK_EVAL_LIMITS.reason).nullable(),
  /** Who accepted it (`autopilot`, or the owner who added an `agent_task`); null until accepted. */
  acceptedBy: Actor.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type TaskEvalCandidate = z.infer<typeof TaskEvalCandidate>;

/**
 * AI-1195: `POST /api/projects/{projectId}/runs/{runId}/eval-case`: the case added from the task,
 * the active cases it retired to stay within the cap (oldest first), and a sentence saying so.
 */
export const AddTaskEvalCaseResponse = z.object({
  case: TaskEvalCandidate,
  retired: z.array(TaskEvalCandidate).max(TASK_EVAL_LIMITS.activeCaseReads),
  message: z.string().max(TASK_EVAL_LIMITS.reason * 2),
});
export type AddTaskEvalCaseResponse = z.infer<typeof AddTaskEvalCaseResponse>;

/** `GET /api/task-evals`: the latest runs, newest first; AI-944: the recorded cases, newest first. */
export const TaskEvalsResponse = z.object({
  runs: z.array(TaskEvalRun).max(TASK_EVAL_LIMITS.listed),
  cases: z.array(TaskEvalCandidate).max(TASK_EVAL_LIMITS.casesListed).default([]),
});
export type TaskEvalsResponse = z.infer<typeof TaskEvalsResponse>;
