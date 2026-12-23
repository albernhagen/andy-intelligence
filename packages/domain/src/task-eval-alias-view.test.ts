import { describe, expect, it } from "vitest";
import { aliasEvalView } from "./task-eval-alias-view";

describe("aliasEvalView (AI-703)", () => {
  const run = (over: Record<string, unknown>) =>
    ({
      id: "r1",
      status: "finished",
      cases: [{ state: "passed" }, { state: "failed" }],
      stopReason: null,
      verdict: null,
      ...over,
    }) as never;
  const verdict = (over: Record<string, unknown> = {}) => ({
    state: "passed",
    passRate: 80,
    costPerCompletedUsd: 1.5,
    baselineRunId: "r0",
    baselinePassRate: 100,
    baselineCostPerCompletedUsd: 1.25,
    reasons: [],
    ...over,
  });

  it("GivenNoNote_ThenNull", () => {
    expect(aliasEvalView(null, null)).toBeNull();
  });

  it("GivenNoRunStarted_ThenTheNoteSaysWhy", () => {
    expect(aliasEvalView({ runId: null, note: "No eval run started: x" }, null)).toMatchObject({
      state: "not_started",
      line: "No eval run started: x",
    });
  });

  it("GivenTheRunGoneOrRunningOrStopped_ThenItsLine", () => {
    const note = { runId: "r1", note: null };
    expect(aliasEvalView(note, null)?.state).toBe("gone");
    expect(
      aliasEvalView(
        note,
        run({ status: "running", cases: [{ state: "passed" }, { state: "running" }] }),
      )?.line,
    ).toBe("Eval run in progress: 1 of 2 cases done.");
    expect(
      aliasEvalView(note, run({ status: "stopped", stopReason: "the 80% quota reserve" }))?.line,
    ).toBe("The eval run stopped: the 80% quota reserve");
  });

  it("GivenAFinishedRunWithAnEarlierRun_ThenBothSideBySide", () => {
    expect(aliasEvalView({ runId: "r1", note: null }, run({ verdict: verdict() }))).toEqual({
      state: "finished",
      runId: "r1",
      line: "New version: 80% passed, ~$1.50 per passed case. Before the move: 100% passed, ~$1.25 per passed case.",
      passRate: 80,
      costPerPassedUsd: 1.5,
      before: { runId: "r0", passRate: 100, costPerPassedUsd: 1.25 },
    });
  });

  it("GivenAFinishedRunWithNoEarlierRun_ThenItSaysThereWasNone", () => {
    const view = aliasEvalView(
      { runId: "r1", note: null },
      run({
        verdict: verdict({
          state: "no_baseline",
          passRate: 0,
          costPerCompletedUsd: null,
          baselineRunId: null,
          baselinePassRate: null,
          baselineCostPerCompletedUsd: null,
        }),
      }),
    );
    expect(view?.line).toBe(
      "New version: 0% passed, no case passed. No earlier eval run on these models to compare with.",
    );
    expect(view?.before).toBeNull();
  });
});
