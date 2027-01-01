import { z } from "zod";
import { AgentFilesCatchUp } from "./agent-files";
import { Id, Timestamp } from "./common";
import { TicketKey } from "./ticket";

/**
 * Improve runs (AI-1116, ADR-0513, epic AI-938): once a week per project, an agent reads the
 * project's repeated problems, picks at most 3, and opens one PR per problem that fixes its cause,
 * preferring a gate (a check, lint rule or test helper) over a written rule. The run record keeps
 * what it read and what it chose. `evidence`, `change` and `expectedSignal` are agent-written:
 * untrusted plain text, never instructions.
 */

/** AI-1117: caps on one proposed fix's change list. */
export const IMPROVE_FIX_LIMITS = { paths: 30, path: 300 } as const;

/** Caps on one run record (ADR-0028, ADR-0191). */
export const IMPROVE_RUN_LIMITS = {
  /** Problems one run chooses at most. */
  problems: 3,
  /** Longest problem key: the cause, blocker kind, finding kind or finding id it names. */
  key: 80,
  title: 120,
  evidence: 1000,
  change: 500,
  expectedSignal: 300,
  /** AI-1229: the fix's `Catch-up:` answer, when it changes the agent rules template. */
  catchUp: 200,
} as const;

/**
 * What a run reads. `failure_causes`: why the project's agent tasks failed (`RunFailure.cause`).
 * `blockers`: what the tasks reported stopped them (`RunBlocker.kind`). `review_finding_kinds`:
 * review finding kinds repeated across PRs. `weekly_review_findings`: the open findings of the
 * project's weekly reviews. Change verdicts (AI-941) join once readable.
 */
export const ImproveInputKind = z.enum([
  "failure_causes",
  "blockers",
  "review_finding_kinds",
  "weekly_review_findings",
]);
export type ImproveInputKind = z.infer<typeof ImproveInputKind>;

/** One input the run read: how many items, and whether the read hit its cap. */
export const ImproveInput = z.strictObject({
  kind: ImproveInputKind,
  items: z.number().int().nonnegative(),
  /** False when the read hit its cap, so some items may be missing. */
  complete: z.boolean(),
});
export type ImproveInput = z.infer<typeof ImproveInput>;

const isMonday = (day: string) => {
  const date = new Date(`${day}T00:00:00Z`);
  return (
    !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day) && date.getUTCDay() === 1
  );
};

/** A week, as its Monday's date in UTC (`YYYY-MM-DD`). */
export const ImproveWeek = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isMonday, "must be a Monday");

/** The key that names a problem inside its input: a cause, blocker kind, finding kind or id. */
export const ImproveProblemKey = z
  .string()
  .max(IMPROVE_RUN_LIMITS.key)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

/**
 * AI-1117: where a fix goes. `platform`: it fixes andy-intelligence itself (a procedure, a check,
 * the executor), so its PR goes to the platform's repo. `project`: only this project's repo.
 */
export const ImproveFixScope = z.enum(["platform", "project"]);
export type ImproveFixScope = z.infer<typeof ImproveFixScope>;

/** A repo-relative path a fix changes: no leading slash, no `..` segment. */
export const ImproveFixPath = z
  .string()
  .min(1)
  .max(IMPROVE_FIX_LIMITS.path)
  .regex(/^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._@/+-]+$/);

/** The PR that carries a problem's change. */
export const ImprovePullRequest = z.strictObject({
  repo: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/),
  number: z.number().int().positive(),
});

/** One chosen problem and what the run did about it. */
export const ImproveProblem = z.strictObject({
  source: ImproveInputKind,
  key: ImproveProblemKey,
  title: z.string().min(1).max(IMPROVE_RUN_LIMITS.title),
  /** What the input showed: counts, tickets, PRs. */
  evidence: z.string().min(1).max(IMPROVE_RUN_LIMITS.evidence),
  /** The change the PR makes, e.g. "adds a lint rule that fails on …". */
  change: z.string().min(1).max(IMPROVE_RUN_LIMITS.change),
  /** What should move if the change works, e.g. "fewer `timeout` failures on build tasks". */
  expectedSignal: z.string().min(1).max(IMPROVE_RUN_LIMITS.expectedSignal),
  /** Null until the PR opens, and when it never did. */
  pullRequest: ImprovePullRequest.nullable().default(null),
  // AI-1117: where the fix goes and who merges it, set by the platform from the task's result.
  /** Platform-wide or this project only; null on records written before AI-1117. */
  scope: ImproveFixScope.nullable().default(null),
  /** The repo its PR goes to (`owner/name`): the platform's repo or the project's. */
  repo: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/)
    .nullable()
    .default(null),
  /** The paths the change touches, as the task listed them. */
  paths: z.array(ImproveFixPath).max(IMPROVE_FIX_LIMITS.paths).default([]),
  /** Those of `paths` on the kept list (ADR-0124): non-empty means Andy merges the PR. */
  keptPaths: z.array(ImproveFixPath).max(IMPROVE_FIX_LIMITS.paths).default([]),
  /**
   * AI-1218: a managed project's platform fix can't open a PR (ADR-0535), so it is filed as a
   * ticket in the platform project; its key, or null when none was filed (already open, failed).
   */
  ticketKey: TicketKey.nullable().default(null),
});
export type ImproveProblem = z.infer<typeof ImproveProblem>;

/**
 * AI-1117: what the Improve task returns (`platform/procedures/improve.schema.json` mirrors it).
 * More than `IMPROVE_RUN_LIMITS.problems` fixes, or any field out of bounds, fails the whole
 * result: the run is recorded as failed and nothing is opened.
 */
export const ImproveFixOutput = z.strictObject({
  source: ImproveInputKind,
  key: ImproveProblemKey,
  title: z.string().min(1).max(IMPROVE_RUN_LIMITS.title),
  evidence: z.string().min(1).max(IMPROVE_RUN_LIMITS.evidence),
  change: z.string().min(1).max(IMPROVE_RUN_LIMITS.change),
  expectedSignal: z.string().min(1).max(IMPROVE_RUN_LIMITS.expectedSignal),
  scope: ImproveFixScope,
  paths: z.array(ImproveFixPath).min(1).max(IMPROVE_FIX_LIMITS.paths),
  /**
   * AI-1229: only when the fix changes `template/AGENTS.md.template`: the catch-up.json id
   * existing projects need, or "none: <reason>". The publish step writes it on the PR's
   * `Catch-up:` line after cleaning it (agent-written, untrusted); missing → a fixed fallback.
   */
  catchUp: z.string().min(1).max(IMPROVE_RUN_LIMITS.catchUp).optional(),
});
export type ImproveFixOutput = z.infer<typeof ImproveFixOutput>;

export const ImproveOutput = z.strictObject({
  fixes: z.array(ImproveFixOutput).max(IMPROVE_RUN_LIMITS.problems),
  /** AI-1575 (ADR-0792): the catch-up of the agent rules files, only when the input held notes. */
  agentFiles: AgentFilesCatchUp.optional(),
});
export type ImproveOutput = z.infer<typeof ImproveOutput>;

/**
 * AI-1117: where a week's run stands. `started`: its task was started (or is being started).
 * `recorded`: the task's result was stored. `skipped`: the platform started nothing this week
 * (`reason` says why: the dial, a cap, a paused, disabled or repo-less project). `failed`: the
 * task's result was rejected or the task failed; nothing was opened.
 */
export const ImproveRunOutcome = z.enum(["started", "recorded", "skipped", "failed"]);
export type ImproveRunOutcome = z.infer<typeof ImproveRunOutcome>;

/** One project's Improve run for one week. The week is also its id: one run a week. */
export const ImproveRun = z.object({
  projectId: Id,
  week: ImproveWeek,
  inputs: z.array(ImproveInput).max(ImproveInputKind.options.length),
  problems: z.array(ImproveProblem).max(IMPROVE_RUN_LIMITS.problems),
  createdAt: Timestamp,
  // AI-1117: the weekly start. Defaults read a record written before it as a stored result.
  outcome: ImproveRunOutcome.default("recorded"),
  /** Why the week was skipped or failed; null otherwise. */
  reason: z.string().max(500).nullable().default(null),
  /** The agent task the week started; null when none started. */
  runId: Id.nullable().default(null),
});
export type ImproveRun = z.infer<typeof ImproveRun>;

/**
 * AI-1119: how many runs one read returns, newest week first (ADR-0191: a cap on reads before
 * fan-out). `project`: one project's Insights view (about a quarter of weeks). `allProjects`: per
 * project under All projects, where every readable project is read.
 */
export const IMPROVE_RUN_READ_LIMITS = { project: 12, allProjects: 4 } as const;

/** AI-1119: a chosen problem as Insights and MCP show it: its PR with the link to open it. */
export const ImproveProblemView = ImproveProblem.extend({
  pullRequest: ImprovePullRequest.extend({ url: z.url() }).nullable(),
});
export type ImproveProblemView = z.infer<typeof ImproveProblemView>;

export const ImproveRunView = ImproveRun.extend({
  problems: z.array(ImproveProblemView).max(IMPROVE_RUN_LIMITS.problems),
});
export type ImproveRunView = z.infer<typeof ImproveRunView>;

/** AI-1119: one project's Improve runs, newest week first, capped; `more`: older runs exist. */
export const ProjectImproveRuns = z.object({
  projectId: Id,
  projectKey: z.string(),
  projectName: z.string(),
  runs: z.array(ImproveRunView).max(IMPROVE_RUN_READ_LIMITS.project),
  more: z.boolean(),
});
export type ProjectImproveRuns = z.infer<typeof ProjectImproveRuns>;
