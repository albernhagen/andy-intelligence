import { describe, expect, it } from "vitest";
import { BuildsOff, DomainError, GitHubLimited, NoRoute, SlotFull } from "./errors";
import { DISPATCH_FAILED_TEXT } from "./runs";
import { START_FAILED_RUN_TEXT } from "./runs/shared";
import type { Run } from "@andy/contracts";
import { dispatchRetrySpent, startFailureOf, startRefusalOf } from "./start-refusal";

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

describe("dispatchRetrySpent (AI-931)", () => {
  const now = new Date("2026-12-22T12:00:00Z");
  const failedAt = (minutesAgo: number): Run =>
    ({
      status: "failed",
      executor: null,
      error: START_FAILED_RUN_TEXT,
      endedAt: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
    }) as unknown as Run;

  it("flags the second failure, which comes 61 minutes after the first", () => {
    expect(dispatchRetrySpent([failedAt(0), failedAt(61)], now)).toBe(true);
  });
  it("retries a first failure", () => {
    expect(dispatchRetrySpent([failedAt(0)], now)).toBe(false);
  });
  it("ignores a failure from long ago", () => {
    expect(dispatchRetrySpent([failedAt(0), failedAt(300)], now)).toBe(false);
  });
});
