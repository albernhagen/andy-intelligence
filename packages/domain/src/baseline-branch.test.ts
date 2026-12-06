import { describe, expect, it } from "vitest";
import { baselineBranch } from "./baseline-branch";

describe("baselineBranch (AI-564)", () => {
  it.each([
    ["baseline/abc1234", { kind: "registration", sha7: "abc1234" }],
    ["baseline/update-abc1234", { kind: "update", sha7: "abc1234" }],
  ])("GivenTheBranch%s_WhenRead_ThenItsKindAndSourceCommit", (branch, want) => {
    expect(baselineBranch(branch)).toEqual(want);
  });

  it.each([
    "main",
    "baseline/abc123",
    "baseline/ABC1234",
    "baseline/update-abc12345",
    "x/baseline/abc1234",
  ])("GivenTheBranch%s_WhenRead_ThenNull", (branch) => {
    expect(baselineBranch(branch)).toBeNull();
  });
});
