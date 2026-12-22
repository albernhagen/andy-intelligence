import { describe, expect, it } from "vitest";
import { projectStall, type ProjectStallInput } from "./project-stall";

const NOW = new Date("2026-12-22T12:00:00.000Z");
const DAYS_AGO = "2026-12-20T12:00:00.000Z";
const HOUR_AGO = "2026-12-22T11:00:00.000Z";

const input = (over: Partial<ProjectStallInput> = {}): ProjectStallInput => ({
  project: { paused: false, autoBuild: true, lastDispatch: null },
  readyTickets: 2,
  lastTaskStartAt: DAYS_AGO,
  lastMergeAt: DAYS_AGO,
  now: NOW,
  ...over,
});

const dispatched = (
  decision: NonNullable<ProjectStallInput["project"]["lastDispatch"]>["decision"],
) => ({
  paused: false,
  autoBuild: true,
  lastDispatch: { decision, at: DAYS_AGO },
});

describe("projectStall (AI-1064)", () => {
  it("GivenReadyTicketsAndNoStartOrMergeFor24Hours_WhenJudged_ThenStalled", () => {
    expect(projectStall(input())).toEqual({ reason: null, stalled: true });
  });

  it("GivenReadyTicketsAndNeverAnyStartOrMerge_WhenJudged_ThenStalled", () => {
    expect(projectStall(input({ lastTaskStartAt: null, lastMergeAt: null })).stalled).toBe(true);
  });

  it("GivenATaskStartedWithin24Hours_WhenJudged_ThenNotStalled", () => {
    expect(projectStall(input({ lastTaskStartAt: HOUR_AGO })).stalled).toBe(false);
  });

  it("GivenAMergeWithin24Hours_WhenJudged_ThenNotStalled", () => {
    expect(projectStall(input({ lastMergeAt: HOUR_AGO })).stalled).toBe(false);
  });

  it("GivenNoReadyTickets_WhenJudged_ThenNotStalledAndNothingReady", () => {
    expect(projectStall(input({ readyTickets: 0 }))).toEqual({
      reason: "nothing_ready",
      stalled: false,
    });
  });

  it("GivenAPausedProject_WhenJudged_ThenNotStalledAndThePauseIsTheReason", () => {
    const project = { paused: true, autoBuild: true, lastDispatch: null };
    expect(projectStall(input({ project }))).toEqual({ reason: "paused", stalled: false });
  });

  it("GivenAutoBuildOff_WhenJudged_ThenNotStalledAndAutoBuildOffIsTheReason", () => {
    const project = { paused: false, autoBuild: false, lastDispatch: null };
    expect(projectStall(input({ project }))).toEqual({ reason: "auto_build_off", stalled: false });
  });

  it("GivenQuotaAtTheReserve_WhenJudged_ThenNotStalledAndTheQuotaIsTheReason", () => {
    expect(projectStall(input({ project: dispatched("quota_reserve") }))).toEqual({
      reason: "quota_reserve",
      stalled: false,
    });
  });

  it("GivenAPausedProjectWithNoReadyTickets_WhenJudged_ThenThePauseComesFirst", () => {
    const project = { paused: true, autoBuild: false, lastDispatch: null };
    expect(projectStall(input({ project, readyTickets: 0 })).reason).toBe("paused");
  });

  it("GivenTheDispatcherLastWaitedOnWaitingMerges_WhenJudged_ThenStalledWithThatReason", () => {
    expect(projectStall(input({ project: dispatched("prs_waiting_cap") }))).toEqual({
      reason: "prs_waiting_cap",
      stalled: true,
    });
  });

  it("GivenTheDispatcherLastStarted_WhenJudged_ThenNoReason", () => {
    expect(projectStall(input({ project: dispatched("started") })).reason).toBeNull();
  });

  it("GivenAStoredNothingReadyButReadyTicketsNow_WhenJudged_ThenNoReason", () => {
    expect(projectStall(input({ project: dispatched("nothing_ready") })).reason).toBeNull();
  });
});
