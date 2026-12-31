import type { Run } from "@andy/contracts";
import { taskEvalRun } from "@andy/contracts/testing";
import { describe, expect, it } from "vitest";
import { mainBaselineOf, resultOf, routeKeyOf } from "./task-evals";

/** AI-1422: a case shows the exact version its task ran; runs still match on the family name. */

const running = {
  ...taskEvalRun().cases[0]!,
  state: "running" as const,
  runId: "r1",
  model: "opus",
};
const endedOn = (modelVersion: string) =>
  resultOf(running, {
    status: "succeeded",
    modelVersion,
    failure: null,
    blockers: [],
    costUsd: 0.4,
    usage: { turns: 30 },
    error: null,
    evalCase: { criteria: [], judgeModel: null },
    evalGrade: { checks: null, criteria: null, problem: null },
  } as unknown as Run);

describe("eval case model versions (AI-1422)", () => {
  it("GivenACaseThatEnds_ThenItKeepsTheFamilyNameAndAddsTheExactVersion", () => {
    expect(endedOn("claude-opus-9-1")).toMatchObject({
      model: "opus",
      modelVersion: "claude-opus-9-1",
    });
  });

  it("GivenAMainRunOnThePreviousVersion_WhenTheFamilyMoves_ThenItIsStillTheBaseline", () => {
    const cases = [endedOn("claude-opus-9-0")];
    const before = taskEvalRun({ status: "finished", cases, routeKey: routeKeyOf(cases) });

    const moved = routeKeyOf([endedOn("claude-opus-9-1")]);

    expect(mainBaselineOf("next", moved, [before])?.id).toBe(before.id);
  });
});
