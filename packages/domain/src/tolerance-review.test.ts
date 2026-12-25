import { beforeEach, describe, expect, it } from "vitest";
import {
  InMemoryWorkTracker,
  type Dashboard,
  type OutcomeNumber,
  type Project,
  type ToleranceDropRecord,
  type WeekOutcomes,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { outcomeLinesOf } from "./tolerance-guard";
import { ToleranceReview, toleranceLimitsReview, type ReviewProject } from "./tolerance-review";

const NOW = new Date("2026-12-23T09:00:00.000Z");
const WEEK_MS = 7 * 24 * 3_600_000;
// The window's first Monday: 12 finished weeks back from the week under way (Dec 21).
const FROM = new Date(Date.parse("2026-12-21T00:00:00.000Z") - 12 * WEEK_MS);
const STARTS = Array.from({ length: 12 }, (_, i) =>
  new Date(FROM.getTime() + i * WEEK_MS).toISOString(),
);
const CURRENT = "2026-12-21T00:00:00.000Z";
const OWNER = "user:andy";

const v = (value: number): OutcomeNumber => ({ value, gap: null });
const notRead: OutcomeNumber = { value: null, gap: "not_read" };
const fine: WeekOutcomes = {
  cleanMergeShare: v(0.9),
  fixTasksPerPr: v(0.5),
  postDeployFailures: v(0),
  bugsFromMerged: v(0),
  reverts: v(0),
  readyToMergedHours: v(10),
  costPerMerged: v(3),
};

const drop = (week: string, restored: boolean): ToleranceDropRecord => ({
  week,
  outcomes: ["fixTasksPerPr"],
  restored,
  first: true,
});

function project(key: string, weeks: (WeekOutcomes | null)[], drops: ToleranceDropRecord[] = []) {
  return {
    key,
    lines: outcomeLinesOf({ outcomeLimits: {} }),
    drops,
    weeks: weeks.map((outcomes, i) => ({ start: STARTS[i]!, outcomes })),
  } satisfies ReviewProject;
}

const review = (projects: ReviewProject[]) =>
  toleranceLimitsReview(projects, { from: FROM, to: new Date(CURRENT), weekStarts: STARTS }, false);
const limit = (r: ReturnType<typeof review>, o: string) => r.limits.find((l) => l.outcome === o)!;

describe("toleranceLimitsReview", () => {
  it("GivenCrossingsAndDrops_WhenReviewed_ThenEachLimitShowsItsCrossingsProjectsDropsAndRestores", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[3] = { ...fine, fixTasksPerPr: v(2.5) };
    weeks[5] = { ...fine, fixTasksPerPr: v(1.8) };
    const got = review([
      project("AI", weeks, [drop(STARTS[3]!, true), drop(STARTS[5]!, false)]),
      project("BB", Array<WeekOutcomes>(12).fill(fine)),
    ]);
    expect(got.limits.map((l) => l.outcome)).toEqual([
      "cleanMergeShare",
      "fixTasksPerPr",
      "postDeployFailures",
      "reverts",
    ]);
    expect(limit(got, "fixTasksPerPr")).toMatchObject({
      current: 1.5,
      weeksWithValue: 24,
      crossings: 2,
      crossedIn: [{ key: "AI", weeks: 2 }],
      drops: 2,
      restores: 1,
    });
    expect(limit(got, "reverts")).toMatchObject({ crossings: 0, crossedIn: [], drops: 0 });
  });

  it("GivenMostDropsRestored_WhenReviewed_ThenItRecommendsTheWorstRestoredValueAsTheNewLimit", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[2] = { ...fine, fixTasksPerPr: v(1.75) };
    weeks[6] = { ...fine, fixTasksPerPr: v(2.33) };
    const got = limit(
      review([project("AI", weeks, [drop(STARTS[2]!, true), drop(STARTS[6]!, true)])]),
      "fixTasksPerPr",
    );
    expect(got.recommendation).toEqual({
      action: "change",
      limit: 2.4,
      why: "Andy restored 2 of the 2 drops it caused; a limit of 2.4 would have kept those weeks within it.",
    });
  });

  it("GivenARestoredShareDrop_WhenReviewed_ThenTheNewLimitRoundsDownToAWholePercent", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[1] = { ...fine, cleanMergeShare: v(0.456) };
    const d = { ...drop(STARTS[1]!, true), outcomes: ["cleanMergeShare" as const] };
    const got = limit(review([project("AI", weeks, [d])]), "cleanMergeShare");
    expect(got.recommendation).toMatchObject({ action: "change", limit: 0.45 });
  });

  it("GivenARestoredShareOf57Percent_WhenReviewed_ThenTheNewLimitIs57PercentNot56", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[1] = { ...fine, cleanMergeShare: v(0.57) };
    const d = { ...drop(STARTS[1]!, true), outcomes: ["cleanMergeShare" as const] };
    const got = limit(review([project("AI", weeks, [d])]), "cleanMergeShare");
    expect(got.recommendation).toMatchObject({ action: "change", limit: 0.57 });
  });

  it("GivenARestoredFixTaskRatioOf1Point1Plus_WhenReviewed_ThenTheNewLimitRoundsUpToTheTenthAbove", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[1] = { ...fine, fixTasksPerPr: v(1.7000000000000002) };
    const got = limit(review([project("AI", weeks, [drop(STARTS[1]!, true)])]), "fixTasksPerPr");
    expect(got.recommendation).toMatchObject({ action: "change", limit: 1.7 });
  });

  it("GivenMixedLimitsAllLooserThanTheProposal_WhenReviewed_ThenItRecommendsKeeping", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[1] = { ...fine, reverts: v(2) };
    const d = { ...drop(STARTS[1]!, true), outcomes: ["reverts" as const] };
    const a = {
      ...project("AI", weeks, [d]),
      lines: outcomeLinesOf({ outcomeLimits: { reverts: 3 } }),
    };
    const b = { ...project("BB", weeks), lines: outcomeLinesOf({ outcomeLimits: { reverts: 2 } }) };
    expect(limit(review([a, b]), "reverts").recommendation).toEqual({
      action: "keep",
      limit: 1,
      why: "Every project's limit already covers the restored weeks.",
    });
  });

  it("GivenDropsAndyKept_WhenReviewed_ThenItRecommendsKeepingTheLimit", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[2] = { ...fine, fixTasksPerPr: v(2) };
    weeks[4] = { ...fine, fixTasksPerPr: v(2) };
    const got = limit(
      review([project("AI", weeks, [drop(STARTS[2]!, true), drop(STARTS[4]!, false)])]),
      "fixTasksPerPr",
    );
    expect(got.recommendation).toEqual({
      action: "keep",
      limit: 1.5,
      why: "Andy kept 1 of the 2 drops it caused.",
    });
  });

  it("GivenNoCrossing_WhenReviewed_ThenItRecommendsKeepingTheLimit", () => {
    const got = limit(review([project("AI", Array<WeekOutcomes>(12).fill(fine))]), "reverts");
    expect(got.recommendation).toEqual({ action: "keep", limit: 1, why: "No week crossed it." });
  });

  it("GivenFewerThanTheMinimumWeeksWithAValue_WhenReviewed_ThenItSaysHowMuchDataAndRecommendsNothing", () => {
    const weeks: (WeekOutcomes | null)[] = Array<WeekOutcomes | null>(12).fill(null);
    for (let i = 0; i < 7; i++) weeks[i] = fine;
    const got = review([project("AI", weeks)]);
    expect(got.minWeeks).toBe(8);
    expect(limit(got, "reverts")).toMatchObject({ weeksWithValue: 7, recommendation: null });
  });

  it("GivenAPartialOrCappedWeek_WhenReviewed_ThenThatWeekHasNoValueAndDoesNotCountAsWithinTheLimit", () => {
    const weeks = Array<WeekOutcomes>(12).fill({ ...fine, reverts: notRead });
    for (let i = 0; i < 7; i++) weeks[i] = fine;
    const got = limit(review([project("AI", weeks)]), "reverts");
    expect(got.weeksWithValue).toBe(7);
    expect(got.recommendation).toBeNull();
  });

  it("GivenADropOutsideTheWeeks_WhenReviewed_ThenItIsNotCounted", () => {
    const got = limit(
      review([project("AI", Array<WeekOutcomes>(12).fill(fine), [drop(CURRENT, true)])]),
      "fixTasksPerPr",
    );
    expect(got.drops).toBe(0);
  });

  it("GivenProjectsWithDifferentLimits_WhenReviewed_ThenTheCurrentLimitIsNull", () => {
    const a = project("AI", Array<WeekOutcomes>(12).fill(fine));
    const b = { ...project("BB", []), lines: outcomeLinesOf({ outcomeLimits: { reverts: 2 } }) };
    expect(limit(review([a, b]), "reverts").current).toBeNull();
    expect(limit(review([a, b]), "fixTasksPerPr").current).toBe(1.5);
  });
});

function weeksWithDrop(): WeekOutcomes[] {
  const weeks = Array<WeekOutcomes>(12).fill(fine);
  weeks[2] = { ...fine, fixTasksPerPr: v(2) };
  return weeks;
}

describe("ToleranceReview", () => {
  let tracker: InMemoryWorkTracker;
  let ai: Project;
  let bb: Project;
  let service: ToleranceReview;
  const canRead = () => Promise.resolve(true);

  const board = (projects: Project[], weeks: WeekOutcomes[]): Dashboard =>
    ({
      partial: [],
      projects: projects.map((p) => ({
        projectId: p.id,
        key: p.key,
        weeks: [...STARTS, CURRENT].map((start, i) => ({
          start,
          // The week under way crosses everything; the review must leave it out.
          outcomes: i < 12 ? weeks[i] : { ...fine, reverts: v(9) },
        })),
      })),
    }) as unknown as Dashboard;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker(() => NOW);
    ai = await tracker.createProject({ name: "AI", key: "AI", repos: ["acme/ai"] });
    bb = await tracker.createProject({ name: "BB", key: "BB", repos: ["acme/bb"] });
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[2] = { ...fine, fixTasksPerPr: v(2) };
    await tracker.updateProject(ai.id, { toleranceDropLog: [drop(STARTS[2]!, true)] });
    service = new ToleranceReview({
      tracker,
      dashboard: { all: async () => board([ai, bb], weeks) },
      now: () => NOW,
    });
  });

  it("GivenFinishedWeeks_WhenRead_ThenTheWeekUnderWayIsLeftOut", async () => {
    const { review: got } = await service.read(canRead, OWNER);
    expect(got.from).toBe(FROM.toISOString());
    expect(got.projects).toEqual(["AI", "BB"]);
    expect(limit(got, "reverts").crossings).toBe(0);
  });

  it("GivenARecommendationNotAccepted_WhenRead_ThenNoLimitChanges", async () => {
    const { review: got } = await service.read(canRead, OWNER);
    expect(limit(got, "fixTasksPerPr").recommendation).toMatchObject({
      action: "change",
      limit: 2,
    });
    expect((await tracker.getProject(ai.id))!.outcomeLimits).toEqual({});
  });

  it("GivenAndy_WhenHeAcceptsARecommendation_ThenOnlyThatLimitChangesOnEveryProject", async () => {
    await tracker.updateProject(bb.id, { outcomeLimits: { reverts: 2 } });
    const got = await service.accept("fixTasksPerPr", 2, OWNER, canRead);
    expect(got).toEqual({ outcome: "fixTasksPerPr", limit: 2, projects: ["AI", "BB"] });
    expect((await tracker.getProject(ai.id))!.outcomeLimits).toEqual({ fixTasksPerPr: 2 });
    expect((await tracker.getProject(bb.id))!.outcomeLimits).toEqual({
      reverts: 2,
      fixTasksPerPr: 2,
    });
  });

  it("GivenAProjectWithALooserLimit_WhenAndyAccepts_ThenThatProjectIsNotTightened", async () => {
    await tracker.updateProject(bb.id, { outcomeLimits: { fixTasksPerPr: 3 } });
    ai = (await tracker.getProject(ai.id))!;
    bb = (await tracker.getProject(bb.id))!;
    const { review: got } = await service.read(canRead, OWNER);
    expect(limit(got, "fixTasksPerPr")).toMatchObject({
      current: null,
      recommendation: { action: "change", limit: 2 },
    });
    expect(await service.accept("fixTasksPerPr", 2, OWNER, canRead)).toEqual({
      outcome: "fixTasksPerPr",
      limit: 2,
      projects: ["AI"],
    });
    expect((await tracker.getProject(ai.id))!.outcomeLimits).toEqual({ fixTasksPerPr: 2 });
    expect((await tracker.getProject(bb.id))!.outcomeLimits).toEqual({ fixTasksPerPr: 3 });
  });

  it("GivenAPartialReview_WhenAccepting_ThenRefusedAndNothingChanges", async () => {
    const capped = new ToleranceReview({
      tracker,
      dashboard: {
        all: async () => ({ ...board([ai, bb], weeksWithDrop()), partial: ["projects"] }),
      },
      now: () => NOW,
    });
    expect((await capped.read(canRead, OWNER)).review.partial).toBe(true);
    await expect(capped.accept("fixTasksPerPr", 2, OWNER, canRead)).rejects.toThrow(/capped/);
    expect((await tracker.getProject(ai.id))!.outcomeLimits).toEqual({});
    expect((await tracker.getProject(bb.id))!.outcomeLimits).toEqual({});
  });

  it("GivenLimitsChangedBetweenTheReadAndAWrite_WhenAccepting_ThenRefusedWithAConflict", async () => {
    const updateProject = tracker.updateProject.bind(tracker);
    let writes = 0;
    const racing = new ToleranceReview({
      tracker: {
        listProjects: () => tracker.listProjects(),
        updateProject: async (id, patch, guard) => {
          writes += 1;
          // Someone changes BB's limits after the review was read, just before its write.
          if (id === bb.id) await updateProject(bb.id, { outcomeLimits: { reverts: 2 } });
          return updateProject(id, patch, guard);
        },
      },
      dashboard: { all: async () => board([ai, bb], weeksWithDrop()) },
      now: () => NOW,
    });
    await expect(racing.accept("fixTasksPerPr", 2, OWNER, canRead)).rejects.toThrow(
      /BB's limits changed since the review was read/,
    );
    expect(writes).toBe(2);
    // AI was written before the conflict (the accepted partial outcome, ADR-0587); BB was not.
    expect((await tracker.getProject(ai.id))!.outcomeLimits).toEqual({ fixTasksPerPr: 2 });
    expect((await tracker.getProject(bb.id))!.outcomeLimits).toEqual({ reverts: 2 });
  });

  it("GivenACallerWithoutChangeProjectSettings_WhenAccepting_ThenRefusedAndNothingChanges", async () => {
    await expect(service.accept("fixTasksPerPr", 2, "autopilot", canRead)).rejects.toThrow();
    await expect(service.accept("fixTasksPerPr", 2, "system", canRead)).rejects.toThrow();
    expect((await tracker.getProject(ai.id))!.outcomeLimits).toEqual({});
  });

  it("GivenALimitTheReviewDoesNotRecommend_WhenAccepting_ThenRefusedAndNothingChanges", async () => {
    await expect(service.accept("fixTasksPerPr", 3, OWNER, canRead)).rejects.toThrow(DomainError);
    await expect(service.accept("reverts", 1, OWNER, canRead)).rejects.toThrow(DomainError);
    expect((await tracker.getProject(ai.id))!.outcomeLimits).toEqual({});
  });
});

describe("toleranceLimitsReview after an accept", () => {
  it("GivenTheRecommendedLimitIsInForce_WhenReviewedAgain_ThenItRecommendsKeepingIt", () => {
    const weeks = Array<WeekOutcomes>(12).fill(fine);
    weeks[2] = { ...fine, fixTasksPerPr: v(2) };
    const p = {
      ...project("AI", weeks, [drop(STARTS[2]!, true)]),
      lines: outcomeLinesOf({ outcomeLimits: { fixTasksPerPr: 2 } }),
    };
    expect(limit(review([p]), "fixTasksPerPr").recommendation).toEqual({
      action: "keep",
      limit: 2,
      why: "Its limit of 2 already covers the restored weeks.",
    });
  });
});
