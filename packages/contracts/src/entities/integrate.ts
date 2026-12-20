import { z } from "zod";

/**
 * The integrator's result (AI-857, ADR-0352): once every ticket of an epic has merged, one
 * read-only agent task runs the project's e2e command on the latest default branch and reports
 * this. `platform/procedures/integrate.schema.json` is its JSON twin. Untrusted agent text.
 */
export const IntegrateVerdict = z.enum(["pass", "fail", "not_run"]);
export type IntegrateVerdict = z.infer<typeof IntegrateVerdict>;

/** Failure groups one result lists at most: each opens one bug ticket (ADR-0191: a bounded write). */
export const INTEGRATE_FAILURES_MAX = 5;

/**
 * One group of failing tests with one cause (AI-858, ADR-0357): it becomes one bug ticket inside
 * the epic. Two tests that fail for the same reason are one group naming both.
 */
export const IntegrateFailure = z.object({
  /** The shared cause in plain words, as the output shows it. */
  cause: z.string().trim().min(1).max(300),
  /** The failing tests' names, as the output prints them. */
  tests: z.array(z.string().trim().min(1).max(200)).min(1).max(20),
  /** The output lines that show this group's failure, secrets redacted. */
  logs: z.string().max(4000).default(""),
});
export type IntegrateFailure = z.infer<typeof IntegrateFailure>;

export const IntegrateOutput = z.object({
  /** Plain words, at most 200: what ran, the verdict and why. */
  summary: z.string().trim().min(1).max(4000),
  /** `not_run`: the command couldn't run here (the blockers say why). */
  verdict: IntegrateVerdict,
  /** The command as run; "" when it didn't run. */
  command: z.string().max(500),
  /** The default branch's commit it ran on, when known. */
  commit: z.string().max(64).nullable().default(null),
  /** The last lines of the command's output, secrets redacted. */
  output: z.string().max(4000).default(""),
  /** `fail`: the failing tests grouped by cause (AI-858); empty for `pass` and `not_run`. */
  failures: z.array(IntegrateFailure).max(INTEGRATE_FAILURES_MAX).default([]),
});
export type IntegrateOutput = z.infer<typeof IntegrateOutput>;

/**
 * Spread into `Run` (AI-858, ADR-0357): an integrate task's checked verdict, so closing its epic
 * can read the last e2e run's result. Null for other steps, a rejected result and older runs.
 */
export const runIntegrateFields = {
  integrateVerdict: IntegrateVerdict.nullable().default(null),
};
