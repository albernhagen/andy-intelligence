import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryWorkTracker,
  type OutcomeNumber,
  type Project,
  type WeekOutcomes,
} from "@andy/contracts";
import {
  ToleranceGuard,
  crossedLines,
  crossingText,
  lowerTolerance,
  toleranceGuardDecision,
  type OutcomeWeek,
} from "./tolerance-guard";
import { CAUSE_RULES, flagForAndy } from "./needs-you-reason";

const NOW = new Date("2026-12-21T09:00:00.000Z");
const WEEK = "2026-12-14T00:00:00.000Z";
const OWNER = "user:andy";

const v = (value: number): OutcomeNumber => ({ value, gap: null });
const none: OutcomeNumber = { value: null, gap: "nothing_merged" };

/** Every number within its line. */
const fine: WeekOutcomes = {
  cleanMergeShare: v(0.9),
  fixTasksPerPr: v(0.5),
  postDeployFailures: v(0),
  bugsFromMerged: { value: null, gap: "no_source" },
  reverts: v(0),
  readyToMergedHours: v(10),
  costPerMerged: v(3),
};
const crossed: WeekOutcomes = { ...fine, fixTasksPerPr: v(2.5) };

describe("crossedLines", () => {
  it("GivenEveryNumberWithinItsLine_WhenChecked_ThenNoneCrosses", () => {
    expect(crossedLines(fine)).toEqual([]);
  });

  it("GivenANumberPastItsLine_WhenChecked_ThenItNamesTheNumberItsValueAndItsLine", () => {
    const got = crossedLines({ ...crossed, cleanMergeShare: v(0.4) });
    expect(got).toEqual([
      { outcome: "cleanMergeShare", value: 0.4, line: 0.6 },
      { outcome: "fixTasksPerPr", value: 2.5, line: 1.5 },
    ]);
    expect(crossingText(got[0]!)).toBe(
      "Agent PRs merged with no hand commit was 40%, past its line of at least 60%",
    );
    expect(crossingText(got[1]!)).toBe(
      "Fix tasks per merged PR was 2.5, past its line of at most 1.5",
    );
  });

  it("GivenANumberWithNoValue_WhenChecked_ThenItDoesNotCross", () => {
    expect(crossedLines({ ...fine, cleanMergeShare: none, reverts: none })).toEqual([]);
  });

  it("GivenANumberExactlyAtItsLine_WhenChecked_ThenItDoesNotCross", () => {
    expect(crossedLines({ ...fine, fixTasksPerPr: v(1.5), cleanMergeShare: v(0.6) })).toEqual([]);
  });
});

describe("lowerTolerance", () => {
  it("GivenEachSize_WhenLowered_ThenOnlySizeTightensOneStep", () => {
    expect(lowerTolerance({ size: null, risk: "high", confidence: "low" })).toEqual({
      size: "L",
      risk: "high",
      confidence: "low",
    });
    expect(lowerTolerance({ size: "M", risk: "low", confidence: "medium" })).toEqual({
      size: "S",
      risk: "low",
      confidence: "medium",
    });
  });

  // AI-1364: risk and confidence hold no answers, so a drop never lowers them.
  it("GivenSizeS_WhenLowered_ThenNullWhateverRiskAndConfidence", () => {
    expect(lowerTolerance({ size: "S", risk: "high", confidence: "low" })).toBeNull();
    expect(lowerTolerance({ size: "S", risk: "medium", confidence: "medium" })).toBeNull();
    expect(lowerTolerance({ size: "S", risk: "low", confidence: "high" })).toBeNull();
  });
});

describe("toleranceGuardDecision", () => {
  const project = {
    autoBuildMaxSize: "M" as const,
    toleranceRisk: "low" as const,
    toleranceConfidence: "medium" as const,
    toleranceDrop: null,
    outcomeLimits: {},
  };

  it("GivenNoWeekOrNoNumbers_WhenDecided_ThenNothing", () => {
    expect(toleranceGuardDecision(project, null)).toEqual({ act: false, why: "no_week" });
    expect(toleranceGuardDecision(project, { start: WEEK, outcomes: null })).toEqual({
      act: false,
      why: "no_week",
    });
  });

  it("GivenADropAlreadyThisWeek_WhenDecided_ThenNotAgain", () => {
    const dropped = {
      ...project,
      toleranceDrop: {
        week: WEEK,
        at: NOW.toISOString(),
        previous: null,
        lowered: null,
        ticketId: null,
      },
    };
    expect(toleranceGuardDecision(dropped, { start: WEEK, outcomes: crossed })).toEqual({
      act: false,
      why: "checked_this_week",
    });
  });
});

describe("ToleranceGuard", () => {
  let tracker: InMemoryWorkTracker;
  let project: Project;
  let week: OutcomeWeek | null;
  let guard: ToleranceGuard;

  const read = async () => (await tracker.getProject(project.id))!;
  const rows = async () =>
    (await tracker.listTickets(project.id)).filter(
      (t) =>
        t.needsAttention &&
        t.needsYouReason?.kind === "system" &&
        t.needsYouReason.cause === "tolerance_lowered",
    );

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker(() => NOW);
    project = await tracker.createProject({ name: "AI", key: "AI", repos: ["acme/ai"] });
    week = { start: WEEK, outcomes: crossed };
    guard = new ToleranceGuard({ tracker, outcomes: () => Promise.resolve(week), now: () => NOW });
  });

  it("GivenANumberPastItsLine_WhenTheWeeklyCheckRuns_ThenTheToleranceDropsOneLevelAndOneRowNamesIt", async () => {
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "lowered" }]);
    const after = await read();
    expect(after.autoBuildMaxSize).toBe("S");
    expect(after.toleranceRisk).toBe("low");
    expect(after.toleranceConfidence).toBe("medium");
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect(row!.stage).toBe("backlog");
    const note = row!.needsYouReason?.kind === "system" ? row!.needsYouReason.note : "";
    expect(note).toContain("Fix tasks per merged PR was 2.5, past its line of at most 1.5");
    expect(note).toContain("lowered one level");
    expect(after.toleranceDrop).toMatchObject({
      week: WEEK,
      previous: { size: "M", risk: "low", confidence: "medium" },
      ticketId: row!.id,
    });
    expect(CAUSE_RULES.tolerance_lowered.action).toEqual({
      kind: "restore_tolerance",
      label: "Restore tolerance",
    });
  });

  it("GivenEveryNumberWithinItsLine_WhenTheWeeklyCheckRuns_ThenNothingChanges", async () => {
    week = { start: WEEK, outcomes: fine };
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "skipped" }]);
    expect((await read()).autoBuildMaxSize).toBe("M");
    expect(await rows()).toEqual([]);
  });

  it("GivenTheCheckRunsTwiceForTheSameWeek_WhenItRunsAgain_ThenItDropsAndAddsTheRowOnce", async () => {
    await guard.pass();
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "skipped" }]);
    expect((await read()).autoBuildMaxSize).toBe("S");
    expect(await rows()).toHaveLength(1);
  });

  it("GivenTheLowestTolerance_WhenANumberCrosses_ThenItStaysAndTheRowShowsOnce", async () => {
    await tracker.updateProject(project.id, {
      autoBuildMaxSize: "S",
      toleranceRisk: "low",
      toleranceConfidence: "high",
    });
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "at_lowest" }]);
    await guard.pass();
    const after = await read();
    expect([after.autoBuildMaxSize, after.toleranceRisk, after.toleranceConfidence]).toEqual([
      "S",
      "low",
      "high",
    ]);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect(all[0]!.needsYouReason?.kind === "system" && all[0]!.needsYouReason.note).toContain(
      "already at its lowest",
    );
  });

  it("GivenAnOpenRow_WhenTheNextWeekCrossesAgain_ThenItDropsOnceMoreOnTheSameRowAndRestoreUndoesBoth", async () => {
    // AI-1364: only the size part drops, so two drops need a start above M.
    await tracker.updateProject(project.id, { autoBuildMaxSize: "L" });
    await guard.pass();
    week = { start: "2026-12-21T00:00:00.000Z", outcomes: crossed };
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "lowered" }]);
    expect((await read()).autoBuildMaxSize).toBe("S");
    expect((await read()).toleranceRisk).toBe("low");
    expect((await read()).toleranceConfidence).toBe("medium");
    const all = await rows();
    expect(all).toHaveLength(1);
    await guard.restore(project.id, all[0]!.id, OWNER);
    const after = await read();
    expect([after.autoBuildMaxSize, after.toleranceConfidence]).toEqual(["L", "medium"]);
  });

  it("GivenARow_WhenAndyPressesRestore_ThenTheToleranceReturnsAndTheRowClears", async () => {
    await guard.pass();
    const [row] = await rows();
    const done = await guard.restore(project.id, row!.id, OWNER);
    expect(done.stage).toBe("done");
    expect(done.needsAttention).toBe(false);
    const after = await read();
    expect(after.autoBuildMaxSize).toBe("M");
    expect(after.toleranceDrop).toMatchObject({ week: WEEK, previous: null, ticketId: null });
    expect(await rows()).toEqual([]);
    // The same week's check doesn't drop it again after the restore.
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "skipped" }]);
    expect((await read()).autoBuildMaxSize).toBe("M");
  });

  it("GivenTwoDropsOnOneRow_WhenAndyPressesRestore_ThenTheLogMarksBothRestored", async () => {
    // AI-1364: only the size part drops, so two drops need a start above M.
    await tracker.updateProject(project.id, { autoBuildMaxSize: "L" });
    await guard.pass();
    week = { start: "2026-12-21T00:00:00.000Z", outcomes: { ...crossed, reverts: v(2) } };
    await guard.pass();
    expect((await read()).toleranceDropLog).toEqual([
      { week: WEEK, outcomes: ["fixTasksPerPr"], restored: false, first: true },
      {
        week: "2026-12-21T00:00:00.000Z",
        outcomes: ["fixTasksPerPr", "reverts"],
        restored: false,
        first: false,
      },
    ]);
    const [row] = await rows();
    await guard.restore(project.id, row!.id, OWNER);
    expect((await read()).toleranceDropLog.map((r) => r.restored)).toEqual([true, true]);
  });

  it("GivenARowAndyKept_WhenALaterRowIsRestored_ThenOnlyTheLaterDropIsMarkedRestored", async () => {
    // AI-1364: only the size part drops, so two drops need a start above M.
    await tracker.updateProject(project.id, { autoBuildMaxSize: "L" });
    await guard.pass();
    const [kept] = await rows();
    await tracker.updateTicket(project.id, kept!.id, { fields: { needsAttention: false } }, OWNER);
    week = { start: "2026-12-21T00:00:00.000Z", outcomes: crossed };
    await guard.pass();
    const [later] = await rows();
    await guard.restore(project.id, later!.id, OWNER);
    expect((await read()).toleranceDropLog.map((r) => [r.first, r.restored])).toEqual([
      [true, false],
      [true, true],
    ]);
  });

  it("GivenAChangedLimit_WhenTheWeeklyCheckRuns_ThenItChecksAgainstTheChangedLimit", async () => {
    await tracker.updateProject(project.id, { outcomeLimits: { fixTasksPerPr: 3 } });
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "skipped" }]);
    expect((await read()).autoBuildMaxSize).toBe("M");
  });

  it("GivenAutopilotOrTheSystem_WhenRestoring_ThenRefused", async () => {
    await guard.pass();
    const [row] = await rows();
    await expect(guard.restore(project.id, row!.id, "autopilot")).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(guard.restore(project.id, row!.id, "system")).rejects.toMatchObject({
      code: "forbidden",
    });
    expect((await read()).autoBuildMaxSize).toBe("S");
  });

  it("GivenATicketThatIsNotARow_WhenRestoring_ThenRefusedAndNothingChanges", async () => {
    const other = await tracker.createTicket(project.id, { title: "Other" }, "system");
    await expect(guard.restore(project.id, other.id, OWNER)).rejects.toMatchObject({
      code: "invalid_transition",
    });
  });

  it("GivenTheRowFailedToFileAfterTheDrop_WhenTheNextWeekCrosses_ThenRestoreStillReturnsTheOriginal", async () => {
    // AI-1364: only the size part drops, so two drops need a start above M.
    await tracker.updateProject(project.id, { autoBuildMaxSize: "L" });
    vi.spyOn(tracker, "createTicket").mockRejectedValueOnce(new Error("store down"));
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "failed" }]);
    expect((await read()).autoBuildMaxSize).toBe("M");
    expect(await rows()).toEqual([]);
    week = { start: "2026-12-21T00:00:00.000Z", outcomes: crossed };
    expect(await guard.pass()).toEqual([{ projectId: project.id, outcome: "lowered" }]);
    const [row, ...more] = await rows();
    expect(more).toEqual([]);
    expect((await read()).toleranceDrop?.previous).toEqual({
      size: "L",
      risk: "low",
      confidence: "medium",
    });
    await guard.restore(project.id, row!.id, OWNER);
    const after = await read();
    expect([after.autoBuildMaxSize, after.toleranceRisk, after.toleranceConfidence]).toEqual([
      "L",
      "low",
      "medium",
    ]);
  });

  it("GivenARowWhoseLinkWasNeverWritten_WhenAndyPressesRestore_ThenTheToleranceReturns", async () => {
    await guard.pass();
    const [row] = await rows();
    const drop = (await read()).toleranceDrop!;
    await tracker.updateProject(project.id, { toleranceDrop: { ...drop, ticketId: null } });
    await guard.restore(project.id, row!.id, OWNER);
    expect((await read()).autoBuildMaxSize).toBe("M");
    expect(await rows()).toEqual([]);
  });

  it("GivenARowTheDropNoLongerPointsTo_WhenAndyPressesRestore_ThenRefusedAndTheRowStays", async () => {
    await guard.pass();
    const [row] = await rows();
    const drop = (await read()).toleranceDrop!;
    const other = await tracker.createTicket(project.id, { title: "Later row" }, "system");
    await tracker.updateProject(project.id, { toleranceDrop: { ...drop, ticketId: other.id } });
    await expect(guard.restore(project.id, row!.id, OWNER)).rejects.toMatchObject({
      code: "invalid_transition",
    });
    expect((await read()).autoBuildMaxSize).toBe("S");
    expect(await rows()).toHaveLength(1);
  });

  it("GivenARestoredRowFlaggedAgain_WhenAndyPressesRestore_ThenRefused", async () => {
    await guard.pass();
    const [row] = await rows();
    const done = await guard.restore(project.id, row!.id, OWNER);
    await flagForAndy(tracker, done, "tolerance_lowered", "Needs you: flagged again.", NOW);
    expect(await rows()).toHaveLength(1);
    await tracker.updateProject(project.id, { autoBuildMaxSize: "S" });
    await expect(guard.restore(project.id, row!.id, OWNER)).rejects.toMatchObject({
      code: "invalid_transition",
    });
    expect((await read()).autoBuildMaxSize).toBe("S");
  });

  it("GivenAndyChangedTheToleranceAfterTheDrop_WhenHePressesRestore_ThenRefusedAndHisChoiceStays", async () => {
    await guard.pass();
    const [row] = await rows();
    await tracker.updateProject(project.id, { autoBuildMaxSize: "L" });
    await expect(guard.restore(project.id, row!.id, OWNER)).rejects.toMatchObject({
      code: "invalid_transition",
    });
    expect((await read()).autoBuildMaxSize).toBe("L");
    expect(await rows()).toHaveLength(1);
  });

  it("GivenAndyChangedTheToleranceSinceTheRead_WhenTheCheckWrites_ThenItSkips", async () => {
    const stale = { ...project };
    await tracker.updateProject(project.id, { autoBuildMaxSize: "L" });
    expect(await guard.check(stale)).toBe("skipped");
    expect((await read()).autoBuildMaxSize).toBe("L");
    expect(await rows()).toEqual([]);
  });
});
