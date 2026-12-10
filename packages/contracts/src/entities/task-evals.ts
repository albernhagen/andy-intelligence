import { z } from "zod";
import { Id, Size, TicketType, Timestamp } from "./common";

/**
 * Task evals (AI-700, ADR-0245): a small fixed set of past tickets replayed through the real
 * agent tool (the executor, its sandbox and the project's checks) at the commit each started
 * from, on the subscription only. One case per file in `platform/evals/tasks/` on the platform
 * repo's default branch; the control plane reads them when Andy starts a run. Case text is
 * reviewed repo data, but the ticket inside is handed to the agent as untrusted data, as any
 * ticket is. Every field is capped (ADR-0028).
 */

export const TASK_EVAL_LIMITS = {
  /** Cases one run takes at most (Andy, Dec 9: "tiny, subscription only"). */
  casesPerRun: 5,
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
} as const;

/** The steps a case can replay: the editing build and fix, and refine (ADR-0245). */
export const TaskEvalStep = z.enum(["build", "refine", "fix"]);
export type TaskEvalStep = z.infer<typeof TaskEvalStep>;

/** A case id: its file name without `.json`. */
export const TaskEvalCaseId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const TicketKeyText = z.string().regex(/^[A-Z][A-Z0-9]{0,9}-\d+$/);
const ProjectKeyText = z.string().regex(/^[A-Z][A-Z0-9]{0,9}$/);
const RepoPath = z
  .string()
  .max(TASK_EVAL_LIMITS.path)
  .regex(/^[A-Za-z0-9_.@-]+(\/[A-Za-z0-9_.@-]+)*$/)
  .refine((p) => !p.split("/").includes(".."), "no .. segments");
const Text = (max: number) => z.string().max(max);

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
  })
  .refine((c) => (c.step === "fix") === (c.fix !== null), {
    message: "a fix case has `fix`; other cases don't",
    path: ["fix"],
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
});
export type RunEvalCase = z.infer<typeof RunEvalCase>;

/** Fields on Run (ADR-0245): set only on eval tasks, which never touch a ticket or open a PR. */
export const runEvalFields = {
  evalCase: RunEvalCase.nullable().default(null),
};

export const TaskEvalCaseState = z.enum(["waiting", "running", "passed", "failed", "skipped"]);
export type TaskEvalCaseState = z.infer<typeof TaskEvalCaseState>;

/**
 * One case's result in a run. `passed` until AI-701's graders: the task finished without a
 * failure, a cap or a blocker. Numbers are null until the task ends, and when it reported none.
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
  /** The model the task ran on (`route.model`), once started. */
  model: z.string().max(100).nullable(),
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
});
export type TaskEvalCaseResult = z.infer<typeof TaskEvalCaseResult>;

export const TaskEvalRunStatus = z.enum(["running", "finished", "stopped"]);
export type TaskEvalRunStatus = z.infer<typeof TaskEvalRunStatus>;

/** An `EventActor` (defined in ./index, which imports this file); set only by the domain. */
const Actor = z.string().min(1).max(200);

/**
 * One eval run (ADR-0245): its cases run one at a time, on the subscription only. `stopped`: the
 * quota reserve was reached, and the cases not started are `skipped` with the reason.
 */
export const TaskEvalRun = z.object({
  id: Id,
  status: TaskEvalRunStatus,
  startedBy: Actor,
  /** Why it started: Andy's start, or a model alias moving (AI-703). */
  trigger: z.string().max(TASK_EVAL_LIMITS.reason),
  cases: z.array(TaskEvalCaseResult).min(1).max(TASK_EVAL_LIMITS.casesPerRun),
  stopReason: z.string().max(TASK_EVAL_LIMITS.reason).nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  endedAt: Timestamp.nullable(),
});
export type TaskEvalRun = z.infer<typeof TaskEvalRun>;

/** `POST /api/task-evals`: start a run; `cases` picks some by id (empty: all, up to the cap). */
export const StartTaskEvalsRequest = z.strictObject({
  cases: z.array(TaskEvalCaseId).max(TASK_EVAL_LIMITS.casesPerRun).default([]),
});
export type StartTaskEvalsRequest = z.infer<typeof StartTaskEvalsRequest>;

/** `GET /api/task-evals`: the latest runs, newest first. */
export const TaskEvalsResponse = z.object({
  runs: z.array(TaskEvalRun).max(TASK_EVAL_LIMITS.listed),
});
export type TaskEvalsResponse = z.infer<typeof TaskEvalsResponse>;
