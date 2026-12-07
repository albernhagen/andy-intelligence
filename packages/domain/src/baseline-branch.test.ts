import { describe, expect, it } from "vitest";
import { baselineBranch, updateBranchName } from "./baseline-branch";

describe("baselineBranch (AI-564)", () => {
  it.each([
    ["baseline/abc1234", { kind: "registration", sha7: "abc1234" }],
    ["baseline/update-abc1234", { kind: "update", sha7: "abc1234" }],
    ["baseline/update-abc1234-0f1e2d3c", { kind: "update", sha7: "abc1234" }],
  ])("GivenTheBranch%s_WhenRead_ThenItsKindAndSourceCommit", (branch, want) => {
    expect(baselineBranch(branch)).toEqual(want);
  });

  it.each([
    "main",
    "baseline/abc123",
    "baseline/ABC1234",
    "baseline/update-abc12345",
    "baseline/update-abc1234-0f1e2d",
    "x/baseline/abc1234",
  ])("GivenTheBranch%s_WhenRead_ThenNull", (branch) => {
    expect(baselineBranch(branch)).toBeNull();
  });
});

describe("updateBranchName (AI-585)", () => {
  it("GivenACommitWithAndWithoutOverrides_WhenNamed_ThenTheConfigHashIsAppendedOnlyWhenGiven", () => {
    const sha = "abc1234".padEnd(40, "0");
    expect(updateBranchName(sha)).toBe("baseline/update-abc1234");
    expect(updateBranchName(sha, "0f1e2d3c")).toBe("baseline/update-abc1234-0f1e2d3c");
    expect(baselineBranch(updateBranchName(sha, "0f1e2d3c"))).toEqual({
      kind: "update",
      sha7: "abc1234",
    });
  });
});
