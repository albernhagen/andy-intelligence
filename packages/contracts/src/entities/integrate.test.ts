import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { INTEGRATE_LIMITS, IntegrateOutput } from "./integrate";
import { QueuedStep, RunStep } from "./common";

// The schema the integrator gets; IntegrateOutput is the control plane's check (AI-857).
const schema = JSON.parse(
  readFileSync(
    new URL("../../../../platform/procedures/integrate.schema.json", import.meta.url),
    "utf8",
  ),
);

const result = (over: Partial<Record<string, unknown>> = {}) => ({
  summary: "Pass: 12 e2e tests.",
  verdict: "pass",
  command: "pnpm run test:e2e",
  passed: true,
  output: "12 passed",
  blockers: [],
  ...over,
});

describe("IntegrateOutput (AI-857)", () => {
  it("GivenTheAgentSchema_WhenComparedWithTheCheck_ThenTheCapsAndFieldsMatch", () => {
    expect(schema.properties.summary.maxLength).toBe(INTEGRATE_LIMITS.summary);
    expect(schema.properties.command.maxLength).toBe(INTEGRATE_LIMITS.command);
    expect(schema.properties.output.maxLength).toBe(INTEGRATE_LIMITS.output);
    expect(schema.properties.verdict.enum).toEqual(["pass", "fail"]);
    expect(schema.required).toEqual([
      "summary",
      "verdict",
      "command",
      "passed",
      "output",
      "blockers",
    ]);
  });

  it("GivenAPassingRun_WhenChecked_ThenAccepted", () => {
    expect(IntegrateOutput.safeParse(result()).success).toBe(true);
    expect(IntegrateOutput.safeParse(result({ verdict: "fail", passed: false })).success).toBe(
      true,
    );
  });

  it("GivenAPassWithAFailedOrMissingCommand_WhenChecked_ThenRejected", () => {
    expect(IntegrateOutput.safeParse(result({ passed: false })).success).toBe(false);
    expect(IntegrateOutput.safeParse(result({ command: "" })).success).toBe(false);
    expect(IntegrateOutput.safeParse(result({ extra: 1 })).success).toBe(false);
  });

  it("GivenTheIntegrateStep_WhenParsed_ThenItIsARunStepAndAQueuedStep", () => {
    expect(RunStep.parse("integrate")).toBe("integrate");
    expect(QueuedStep.parse("integrate")).toBe("integrate");
  });
});
