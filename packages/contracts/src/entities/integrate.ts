import { z } from "zod";
import { ResultBlockers } from "./blockers";

/**
 * The integrator's result (AI-857, ADR-0352): once every ticket of an epic has merged, one agent
 * task runs the project's e2e command on the latest default branch and reports pass or fail.
 * `platform/procedures/integrate.schema.json` is the agent's copy; this schema is the check. All
 * text is untrusted agent output, so every field is capped (ADR-0028).
 */

export const INTEGRATE_LIMITS = {
  summary: 4000,
  command: 200,
  output: 4000,
} as const;

export const IntegrateVerdict = z.enum(["pass", "fail"]);
export type IntegrateVerdict = z.infer<typeof IntegrateVerdict>;

export const IntegrateOutput = z
  .strictObject({
    summary: z.string().trim().min(1).max(INTEGRATE_LIMITS.summary),
    verdict: IntegrateVerdict,
    /** The command run, as given; empty when it couldn't run (a blocker says why). */
    command: z.string().trim().max(INTEGRATE_LIMITS.command),
    passed: z.boolean(),
    /** The last lines that show the result, secrets redacted. */
    output: z.string().max(INTEGRATE_LIMITS.output),
    blockers: ResultBlockers,
  })
  .superRefine((r, ctx) => {
    if (r.verdict === "pass" && !r.passed) {
      ctx.addIssue({ code: "custom", path: ["verdict"], message: "pass needs a passing command" });
    }
    if (r.verdict === "pass" && r.command === "") {
      ctx.addIssue({ code: "custom", path: ["command"], message: "pass needs the command run" });
    }
  });
export type IntegrateOutput = z.infer<typeof IntegrateOutput>;
