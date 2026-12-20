import { z } from "zod";

/**
 * The integrator's result (AI-857, ADR-0352): once every ticket of an epic has merged, one
 * read-only agent task runs the project's e2e command on the latest default branch and reports
 * this. `platform/procedures/integrate.schema.json` is its JSON twin. Untrusted agent text.
 */
export const IntegrateVerdict = z.enum(["pass", "fail", "not_run"]);
export type IntegrateVerdict = z.infer<typeof IntegrateVerdict>;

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
});
export type IntegrateOutput = z.infer<typeof IntegrateOutput>;
