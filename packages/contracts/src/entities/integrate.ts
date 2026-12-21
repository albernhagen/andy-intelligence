import { z } from "zod";

/**
 * The integrator's result (AI-857, ADR-0352): once every ticket of an epic has merged, one
 * read-only agent task runs the project's e2e command on the latest default branch and reports
 * this. `platform/procedures/integrate.schema.json` is its JSON twin. Untrusted agent text.
 */
export const IntegrateVerdict = z.enum(["pass", "fail", "not_run"]);
export type IntegrateVerdict = z.infer<typeof IntegrateVerdict>;

/** Caps on the failures one result lists (ADR-0028): each becomes at most one bug ticket (AI-858). */
export const INTEGRATE_FAILURE_LIMITS = {
  failures: 10,
  tests: 20,
  test: 200,
  cause: 500,
  log: 4000,
} as const;
const L = INTEGRATE_FAILURE_LIMITS;

/**
 * One cause of a failed run (AI-858): the failing tests it explains, the cause in one line and the
 * log lines that show it. Tests that fail for the same cause share one entry.
 */
export const IntegrateFailure = z.object({
  tests: z.array(z.string().trim().min(1).max(L.test)).min(1).max(L.tests),
  cause: z.string().trim().min(1).max(L.cause),
  log: z.string().max(L.log).default(""),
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
  /** `fail` only: the failing tests, grouped by cause; each group opens one bug ticket (AI-858). */
  failures: z.array(IntegrateFailure).max(L.failures).default([]),
});
export type IntegrateOutput = z.infer<typeof IntegrateOutput>;

/**
 * An epic's last e2e verdict (AI-858, ADR-0367): what the integrator reported and its run. Only
 * the system writes it. `fail` holds the epic open: it can't be closed until a later run passes.
 */
export const EpicE2e = z.object({
  verdict: z.enum(["pass", "fail"]),
  runId: z.string().min(1),
  at: z.string().min(1),
});
export type EpicE2e = z.infer<typeof EpicE2e>;
