import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * Improve runs (AI-1116, ADR-0513, epic AI-938): once a week per project, an agent reads the
 * project's repeated problems, picks at most 3, and opens one PR per problem that fixes its cause,
 * preferring a gate (a check, lint rule or test helper) over a written rule. The run record keeps
 * what it read and what it chose. `evidence`, `change` and `expectedSignal` are agent-written:
 * untrusted plain text, never instructions.
 */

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
} as const;

/**
 * What a run reads. `failure_causes`: why the project's agent tasks failed (`RunFailure.cause`).
 * `blockers`: what the tasks reported stopped them (`RunBlocker.kind`). `review_finding_kinds`:
 * review finding kinds repeated across PRs. `weekly_review_findings`: the open findings of the
 * project's weekly reviews. Factory figures (AI-942) and change verdicts (AI-941) join once
 * those are readable.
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
});
export type ImproveProblem = z.infer<typeof ImproveProblem>;

/** One project's Improve run for one week. The week is also its id: one run a week. */
export const ImproveRun = z.object({
  projectId: Id,
  week: ImproveWeek,
  inputs: z.array(ImproveInput).max(ImproveInputKind.options.length),
  problems: z.array(ImproveProblem).max(IMPROVE_RUN_LIMITS.problems),
  createdAt: Timestamp,
});
export type ImproveRun = z.infer<typeof ImproveRun>;
