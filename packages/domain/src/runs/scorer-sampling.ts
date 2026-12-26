import {
  SCORER_SAMPLE_RATE_DEFAULT,
  SCORER_TASKS_DAILY_CAP,
  ScorerGrade,
  type Run,
  type RunStep,
  type ScorerId,
  type ScorerSampling,
} from "@andy/contracts";

/**
 * AI-1256 (ADR-0606): which tasks get scorer grades. Pure, so the sample rate, the cap and the
 * steps' scorers are tested without a run service.
 */

/** Steps whose diff `code_quality` grades: the ones that write code to a PR. */
const CODE_QUALITY_STEPS: ReadonlySet<RunStep> = new Set(["build", "fix"]);

/** The scorers whose rubric applies to `step`, in rubric order. */
export function scorersForStep(step: RunStep): ScorerId[] {
  return [
    ...(CODE_QUALITY_STEPS.has(step) ? (["code_quality"] as const) : []),
    "efficiency",
    "procedure_compliance",
  ];
}

/** The project's sample rate; the default when it has none (older documents, tests' stubs). */
export function scorerSampleRateOf(project: { scorerSampleRate?: number | undefined }): number {
  return project.scorerSampleRate ?? SCORER_SAMPLE_RATE_DEFAULT;
}

/**
 * The sampling decision for a task that starts now. `random` is in [0, 1): the task is sampled
 * when it falls below the rate, so 0% never samples and 100% always does. `scoredToday` is
 * called only for a sampled task: the project's tasks given scorers in the last 24 hours, or
 * null when they couldn't be counted, which counts as the cap reached (fail closed, ADR-0191).
 */
export async function decideScorerSampling(input: {
  step: RunStep;
  rate: number;
  random: () => number;
  scoredToday: () => Promise<number | null>;
}): Promise<ScorerSampling> {
  const sampled = input.rate > 0 && input.random() * 100 < input.rate;
  if (!sampled) return { sampled: false, scorers: [], capped: false };
  const scored = await input.scoredToday();
  if (scored === null || scored >= SCORER_TASKS_DAILY_CAP) {
    return { sampled: true, scorers: [], capped: true };
  }
  return { sampled: true, scorers: scorersForStep(input.step), capped: false };
}

/** Whether a run was given scorers: what the cap counts. */
export function hadScorers(run: Run): boolean {
  return (run.scorerSampling?.scorers.length ?? 0) > 0;
}

/**
 * A report's scorer grades, read leniently like `evalGrade`: a grade that doesn't parse, or one
 * from a scorer the run wasn't given, is dropped; never a rejected report. One grade per scorer.
 */
export function scorerGradesOf(run: Run, reported: unknown): ScorerGrade[] {
  const asked = new Set(run.scorerSampling?.scorers ?? []);
  if (asked.size === 0 || !Array.isArray(reported)) return [];
  const grades = new Map<ScorerId, ScorerGrade>();
  for (const item of reported.slice(0, asked.size * 2)) {
    const parsed = ScorerGrade.safeParse(item);
    if (parsed.success && asked.has(parsed.data.scorer) && !grades.has(parsed.data.scorer)) {
      grades.set(parsed.data.scorer, parsed.data);
    }
  }
  return [...grades.values()];
}
