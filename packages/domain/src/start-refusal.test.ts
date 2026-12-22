import { describe, expect, it } from "vitest";
import { BuildsOff, DomainError, GitHubLimited, NoRoute, SlotFull } from "./errors";
import { DISPATCH_FAILED_TEXT } from "./runs";
import { firstDispatchFailure, startFailureOf, startRefusalOf } from "./start-refusal";

describe("startRefusalOf (AI-868)", () => {
  it("GivenEachKindOfStartError_WhenClassified_ThenItsRefusal", () => {
    expect(startRefusalOf(new NoRoute("not_buildable", "no route", false))).toBe("routing");
    expect(startRefusalOf(new NoRoute("not_refinable", "no route", true))).toBe("model_pin");
    expect(startRefusalOf(new BuildsOff("AI"))).toBe("builds_off");
    expect(startRefusalOf(new DomainError("dispatch_failed", DISPATCH_FAILED_TEXT))).toBe(
      "dispatch",
    );
    for (const err of [
      new SlotFull("full"),
      new GitHubLimited(new Date()),
      new DomainError("spend_cap", "cap"),
      new DomainError("quota_reserve", "reserve"),
      new DomainError("reservation_limit", "limit"),
    ]) {
      expect(startRefusalOf(err), err.code).toBe("cap");
    }
  });

  it("GivenAnotherRefusal_WhenClassified_ThenNone", () => {
    expect(startRefusalOf(new DomainError("invalid_repo", "no repo"))).toBeNull();
    expect(startRefusalOf(new DomainError("not_buildable", "ticket changed"))).toBeNull();
    expect(startRefusalOf(new Error("boom"))).toBeNull();
  });
});

describe("startFailureOf (AI-868)", () => {
  const reason = (note: string, start?: { refusedBy: "cap"; step: "refine" }) => ({
    cause: "start_failed" as const,
    note,
    ...(start ? { start } : {}),
  });

  it("GivenAStoredRefusal_WhenRead_ThenItWins", () => {
    expect(startFailureOf(reason("anything", { refusedBy: "cap", step: "refine" }))).toEqual({
      refusedBy: "cap",
      step: "refine",
    });
  });

  it("GivenAFlagStoredBeforeIt_WhenRead_ThenTheNoteDecidesKindAndStep", () => {
    expect(
      startFailureOf(
        reason(`Refine couldn't start: ${DISPATCH_FAILED_TEXT}: 403. Start it again.`),
      ),
    ).toEqual({ refusedBy: "dispatch", step: "refine" });
    expect(
      startFailureOf(reason("Couldn't start a build task: no usable route for the m tier.")),
    ).toEqual({ refusedBy: "routing", step: "build" });
  });

  it("GivenAFlagWrittenSinceWithNoneOfTheFive_WhenRead_ThenNullNotRouting", () => {
    expect(
      startFailureOf({
        ...reason("Couldn't start a build task: no usable route for the m tier."),
        startRecorded: true,
      }),
    ).toBeNull();
  });

  it("GivenAnotherCause_WhenRead_ThenNull", () => {
    expect(startFailureOf({ cause: "build_cap", note: "x" })).toBeNull();
  });
});

describe("firstDispatchFailure (AI-931)", () => {
  const failed = (step: "build" | "refine") => ({
    step,
    executor: null,
    error: "starting it failed: GitHub 502",
  });
  const ended = { step: "build" as const, executor: null, error: "task failed" };

  it("lets the first dispatch error retry on a later pass", () => {
    expect(firstDispatchFailure([failed("build")], "build")).toBe(true);
  });

  it("flags the second in a row", () => {
    expect(firstDispatchFailure([failed("build"), failed("build")], "build")).toBe(false);
  });

  it("counts only the step's own runs", () => {
    expect(firstDispatchFailure([failed("build"), failed("refine")], "build")).toBe(true);
  });

  it("starts counting again after a run that ended another way", () => {
    expect(firstDispatchFailure([failed("build"), ended, failed("build")], "build")).toBe(true);
  });
});
