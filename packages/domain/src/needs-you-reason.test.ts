import type { RunNeedsYouReason, Run } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { InMemoryWorkTracker, NeedsYouCause, NEEDS_YOU_NOTE_MAX } from "@andy/contracts";
import {
  adviceLine,
  CAUSE_ADVICE,
  failureReason,
  flagForAndy,
  needsYouAdvice,
  needsYouReasonOf,
  questionsFlag,
  systemReasonOf,
} from "./needs-you-reason";

const AT = "2026-12-01T05:00:00.000Z";
const reason = (over: Partial<RunNeedsYouReason> = {}): RunNeedsYouReason => ({
  kind: "task_failed",
  step: "build",
  runId: "run-1",
  reason: "Agent stopped: error_max_turns",
  logUrl: "https://github.com/o/r/actions/runs/1",
  at: AT,
  ...over,
});

describe("needsYouAdvice", () => {
  it("GivenATicketAFailedTaskFlagged_WhenAdvised_ThenTheReasonAndARestart", () => {
    const advice = needsYouAdvice({ needsAttention: true, needsYouReason: reason() })!;
    expect(advice).toMatchObject({
      platform: false,
      headline: "The build task failed",
      reason: "Agent stopped: error_max_turns",
      nextStep: "Check the task's log, then start the build task again.",
      runId: "run-1",
      logUrl: "https://github.com/o/r/actions/runs/1",
    });
    expect(adviceLine(advice)).toBe("The build task failed: Agent stopped: error_max_turns");
  });

  it("GivenThePlatformFailedBeforeTheAgentRan_WhenAdvised_ThenItSaysARestartWontHelp", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ kind: "platform_failed", reason: "The sandbox check failed" }),
    })!;
    expect(advice.platform).toBe(true);
    expect(advice.headline).toBe("The platform failed before the build agent ran");
    expect(advice.nextStep).toMatch(/^Not your ticket's fault: the platform needs a fix\./);
    expect(advice.nextStep).toMatch(/won't help until it is fixed\.$/);
  });

  it("GivenALostLocalTask_WhenAdvised_ThenTheRunnerChoices", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: reason({ kind: "task_lost", reason: "" }),
    })!;
    expect(adviceLine(advice)).toBe("The local build task was lost");
    expect(advice.nextStep).toMatch(/once the runner is back/);
  });

  it("GivenASystemFlag_WhenAdvised_ThenItsHeadlineNoteAndNextStep", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: systemReasonOf(
        "fix_cap",
        "Needs you: checks still fail on PR #9.",
        new Date(AT),
      ),
    })!;
    expect(advice).toMatchObject({
      kind: "system",
      cause: "fix_cap",
      headline: "CI fix tasks are used up for this PR",
      reason: "checks still fail on PR #9.",
      nextStep: "Fix the PR's branch by hand, or close the PR.",
      move: null,
      runId: null,
    });
    expect(adviceLine(advice)).toBe("CI fix tasks are used up for this PR");
  });

  it("GivenAStuckVerifyingTicketWithNoStoredReason_WhenAdvised_ThenItSaysWhyAndOffersDone", () => {
    const advice = needsYouAdvice({
      needsAttention: true,
      needsYouReason: null,
      stage: "verifying",
    })!;
    // Flagged by hand or before ADR-0189: no claim about how long it has waited.
    expect(advice).toMatchObject({
      headline: "Flagged for you while in Verifying",
      move: "done",
      reason: "",
    });
    expect(advice.nextStep).toMatch(/move the ticket to Done/);
  });

  it("GivenEveryCause_WhenAdvised_ThenEachHasAHeadlineAndANextStep", () => {
    // ADR-0189 (Andy, 2026-12-02): nothing flags Andy without a why and a next step.
    for (const cause of NeedsYouCause.options) {
      expect(CAUSE_ADVICE[cause].headline.length).toBeGreaterThan(0);
      expect(CAUSE_ADVICE[cause].nextStep).toMatch(/\.$/);
    }
  });

  it("GivenNoStoredReasonOrAClearedFlag_WhenAdvised_ThenNull", () => {
    expect(needsYouAdvice({ needsAttention: true, needsYouReason: null })).toBeNull();
    expect(needsYouAdvice({ needsAttention: false, needsYouReason: reason() })).toBeNull();
  });
});

describe("failureReason", () => {
  it("GivenALongReport_WhenCut_ThenItsFirstLineWithinTheStoredLength", () => {
    expect(failureReason("\n  first line \nsecond")).toBe("first line");
    expect(failureReason(null)).toBe("");
    const cut = failureReason("x".repeat(400));
    expect(cut).toHaveLength(300);
    expect(cut.endsWith("…")).toBe(true);
  });
});

describe("needsYouReasonOf", () => {
  const run = (executorRun?: string) =>
    ({ id: "run-1", step: "build", links: { executorRun } }) as Pick<Run, "id" | "step" | "links">;

  it("GivenARunWithALog_WhenStored_ThenItsHttpsLogLink", () => {
    expect(needsYouReasonOf(run("https://x.test/log"), "task_failed", "why", new Date(AT))).toEqual(
      reason({ reason: "why", logUrl: "https://x.test/log" }),
    );
  });

  it("GivenNoLogOrANonHttpsOne_WhenStored_ThenNoLink", () => {
    expect(needsYouReasonOf(run(), "task_failed", "why", new Date(AT)).logUrl).toBeNull();
    expect(
      needsYouReasonOf(run("http://x.test/log"), "task_failed", "why", new Date(AT)).logUrl,
    ).toBeNull();
  });
});

describe("systemReasonOf", () => {
  it("GivenALongNoteWithANeedsYouPrefix_WhenStored_ThenThePrefixGoesAndItIsCut", () => {
    const r = systemReasonOf("sync_cap", `Needs you: ${"x".repeat(900)}`, new Date(AT));
    expect(r.note.startsWith("x")).toBe(true);
    expect(r.note).toHaveLength(NEEDS_YOU_NOTE_MAX);
    expect(r.note.endsWith("…")).toBe(true);
  });

  it("GivenAnEmptyNote_WhenStored_ThenTheHeadlineStandsIn", () => {
    expect(systemReasonOf("todo", "  ", new Date(AT)).note).toBe("A step for you");
  });
});

describe("questionsFlag", () => {
  it("GivenWaitingOrNot_WhenBuilt_ThenFlaggedWithTheQuestionsOrCleared", () => {
    expect(questionsFlag(true, new Date(AT))).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "questions" },
    });
    expect(questionsFlag(false, new Date(AT))).toEqual({ needsAttention: false });
  });
});

describe("flagForAndy", () => {
  it("GivenATicket_WhenFlagged_ThenTheNoteIsOnTheTimelineAndStoredBesideTheFlag", async () => {
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({ name: "AI", key: "AI" });
    const t = await tracker.createTicket(project.id, { title: "x" }, "andy");
    await flagForAndy(tracker, t, "epic_sync", "Couldn't sync the epic.", new Date(AT));
    const flagged = await tracker.getTicket(project.id, t.id);
    expect(flagged).toMatchObject({
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "epic_sync", note: "Couldn't sync the epic." },
    });
    const events = await tracker.listEvents(project.id, t.id);
    expect(events.some((e) => e.kind === "comment" && e.body === "Couldn't sync the epic.")).toBe(
      true,
    );
  });
});
