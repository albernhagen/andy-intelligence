import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runContext } from "./executor-workflow-testlib.mjs";

/**
 * AI-1585: the control plane records which workflow run a task was dispatched as only after
 * GitHub has started it, so a quick runner is refused the context (403) for a moment. The context
 * step of `claude-executor.yml`, run as written, asks again for that one refusal.
 */

const VERIFY = {
  runId: "run1",
  step: "verify",
  model: "haiku",
  maxTurns: 10,
  prompt: "Check the deployment.",
  verify: { url: "https://medi.example.com/", gitSha: "a".repeat(40) },
};
const refusal = (error) => JSON.stringify({ error, details: [] });
const NOT_ITS_RUN = refusal("this run was not started for the caller");

describe("executor: context asked before the run is recorded (AI-1585)", () => {
  it("GivenTheRunIsNotRecordedYet_WhenTheContextIsRead_ThenItAsksAgainAndGoesOn", () => {
    const r = runContext(VERIFY, {}, { refusals: 2, refusal: NOT_ITS_RUN });
    expect(r.status, r.log).toBe(0);
    expect(r.value("step")).toBe("verify");
    expect(r.calls).toBe(3);
    expect(r.waits).toEqual([2, 4]);
  });

  it("GivenTheRefusalStays_WhenTheContextIsRead_ThenItFailsAfterAMinuteWithTheReason", () => {
    const r = runContext(VERIFY, {}, { refusals: 99, refusal: NOT_ITS_RUN });
    expect(r.status).not.toBe(0);
    expect(r.calls).toBe(6);
    expect(r.waits).toEqual([2, 4, 8, 16, 30]);
    expect(r.value("error")).toContain("returned HTTP 403");
    expect(r.value("error")).toContain("this run was not started for the caller");
  });

  it("GivenAnotherRefusal_WhenTheContextIsRead_ThenItFailsAtOnce", () => {
    const other = refusal("the caller's repo is not registered to the run's project");
    const r = runContext(VERIFY, {}, { refusals: 99, refusal: other });
    expect(r.status).not.toBe(0);
    expect(r.calls).toBe(1);
    expect(r.waits).toEqual([]);
    expect(r.value("error")).toContain("is not registered");
  });

  it("GivenTheRefusalStays_WhenTheRunbookIsRead_ThenItNamesTheWrongWorkflowBranchOrRef", () => {
    const runbook = readFileSync(
      join(import.meta.dirname, "../docs/runbooks/agent-runs.md"),
      "utf8",
    );
    const row = runbook.split("\n").find((line) => line.includes("not started for the caller"));
    expect(row).toContain("another workflow or branch");
    expect(row).toContain("`claude-executor.yml` at a ref other than `main`");
  });
});
