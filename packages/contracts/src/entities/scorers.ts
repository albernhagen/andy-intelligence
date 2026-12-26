import { z } from "zod";

/**
 * AI-1256 (ADR-0606): scorers grade a sample of agent tasks against a rubric. A rubric is a
 * procedure doc at `platform/procedures/scorers/<id with dashes>.md`. Nothing runs a scorer yet:
 * this file holds what a grade is, the project's sample rate and the sampling decision a task
 * carries to its executor.
 */

/** The scorers there are; each names its rubric doc (`code_quality` reads `code-quality.md`). */
export const ScorerId = z.enum(["code_quality", "efficiency", "procedure_compliance"]);
export type ScorerId = z.infer<typeof ScorerId>;

export const SCORER_LIMITS = {
  /** A grade's reasoning, in characters. */
  reasoning: 500,
  label: 60,
} as const;

/**
 * One scorer's grade of one task: the rubric's label for it, a score from 0 to 1, the rubric's
 * pass mark, and whether the score reached it.
 */
export const ScorerGrade = z.object({
  scorer: ScorerId,
  label: z.string().min(1).max(SCORER_LIMITS.label),
  score: z.number().min(0).max(1),
  passMark: z.number().min(0).max(1),
  passed: z.boolean(),
  reasoning: z.string().max(SCORER_LIMITS.reasoning),
});
export type ScorerGrade = z.infer<typeof ScorerGrade>;

/** Percent of a project's agent tasks that are sampled when it has no setting (ADR-0606). */
export const SCORER_SAMPLE_RATE_DEFAULT = 25;

/** A project's scorer sample rate: whole percent, 0 (never) to 100 (every task). */
export const ScorerSampleRate = z.number().int().min(0).max(100);

/**
 * The scorer cap (ADR-0191, ADR-0606): at most this many sampled tasks per project in a rolling
 * 24 hours get scorers, since each scorer is a model call on automatic spend.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const SCORER_TASKS_DAILY_CAP = 20;

/**
 * The sampling decision made when a task starts. `sampled`: the sample rate picked it.
 * `scorers`: the scorers the executor runs, empty when it wasn't sampled or the cap stopped it.
 * `capped`: it was sampled but the scorer cap was reached, so no scorer runs.
 */
export const ScorerSampling = z.object({
  sampled: z.boolean(),
  scorers: z.array(ScorerId).max(ScorerId.options.length),
  capped: z.boolean(),
});
export type ScorerSampling = z.infer<typeof ScorerSampling>;

/** Fields on Run: the decision and the grades the executor reported. Defaults cover older runs. */
export const runScorerFields = {
  /** Null for tasks started before AI-1256, and for tasks that are never sampled (evals). */
  scorerSampling: ScorerSampling.nullable().default(null),
  /** The scorers' grades from the task's report; empty until a scorer runs. */
  scorerGrades: z.array(ScorerGrade).max(ScorerId.options.length).default([]),
};
