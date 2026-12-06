import { describe, expect, it } from "vitest";
import {
  epicsToBreakDown,
  firstStoriesStep,
  hasNoStories,
  waitingEpicsToBreakDown,
  type RoadmapLike,
} from "./first-stories";

const epic = (key: string, total = 0, stage = "backlog") => ({
  key,
  title: `Epic ${key}`,
  stage,
  progress: { total },
});
const milestone = (id: string, status: string, epicKeys: string[], done = false) => ({
  id,
  name: `M ${id}`,
  status,
  done,
  epicKeys,
});
const roadmap = (
  milestones: RoadmapLike["milestones"],
  epics: RoadmapLike["epics"],
): RoadmapLike => ({ projectId: "medi", milestones, epics });

describe("first stories (AI-430)", () => {
  it("GivenAnApprovedMilestoneWithEmptyEpics_WhenRead_ThenThoseEpicsInOrder", () => {
    const r = roadmap(
      [
        milestone("m1", "approved", ["A-1", "A-2", "A-3", "A-4"]),
        milestone("m2", "approved", ["A-5"]),
      ],
      [epic("A-1"), epic("A-2", 3), epic("A-3", 0, "done"), epic("A-4"), epic("A-5")],
    );
    expect(epicsToBreakDown(r).map((e) => e.key)).toEqual(["A-1", "A-4"]);
    expect(epicsToBreakDown(r)[0]).toMatchObject({ projectId: "medi", milestoneName: "M m1" });
    expect(firstStoriesStep(r)).toMatchObject({ kind: "break_down" });
  });

  it("GivenTheFirstMilestoneBrokenDown_WhenRead_ThenTheNextApprovedOnesEpics", () => {
    const r = roadmap(
      [
        milestone("m0", "parked", ["A-0"]),
        milestone("m1", "approved", ["A-1"]),
        milestone("m2", "not_reviewed", ["A-2"]),
        milestone("m3", "approved", ["A-3", "A-9"]),
      ],
      [epic("A-0"), epic("A-1", 2), epic("A-2"), epic("A-3")],
    );
    expect(epicsToBreakDown(r).map((e) => e.key)).toEqual(["A-3"]);
  });

  it("GivenNoApprovedMilestone_WhenRead_ThenApproveFirst", () => {
    const r = roadmap(
      [milestone("m1", "not_reviewed", ["A-1"]), milestone("m2", "not_reviewed", [])],
      [epic("A-1")],
    );
    expect(firstStoriesStep(r)).toEqual({ kind: "approve", milestones: 2 });
  });

  it("GivenNothingWaiting_WhenRead_ThenNull", () => {
    expect(firstStoriesStep(roadmap([], []))).toBeNull();
    const built = roadmap([milestone("m1", "approved", ["A-1"])], [epic("A-1", 4)]);
    expect(firstStoriesStep(built)).toBeNull();
    const finished = roadmap([milestone("m1", "approved", ["A-1"], true)], [epic("A-1")]);
    expect(firstStoriesStep(finished)).toBeNull();
  });
});

describe("hasNoStories", () => {
  it("GivenEpics_WhenAnyHasATicket_ThenFalse", () => {
    const r = (totals: number[]): RoadmapLike => ({
      projectId: "p",
      milestones: [],
      epics: totals.map((t, i) => epic(`P-${i}`, t)),
    });
    expect(hasNoStories(r([0, 0]))).toBe(true);
    expect(hasNoStories(r([]))).toBe(true);
    expect(hasNoStories(r([0, 2]))).toBe(false);
  });
});

describe("waitingEpicsToBreakDown (AI-539)", () => {
  it("GivenANewAndAnEstablishedProject_WhenRead_ThenOnlyTheNewOnesEpicsLessDraftedOnes", () => {
    const fresh = roadmap(
      [milestone("m1", "approved", ["MEDI-1", "MEDI-2"])],
      [epic("MEDI-1"), epic("MEDI-2")],
    );
    const established: RoadmapLike = {
      projectId: "ai",
      milestones: [milestone("m2", "approved", ["AI-1", "AI-2"])],
      epics: [epic("AI-1", 3), epic("AI-2")],
    };
    const keys = (drafted?: string[]) =>
      waitingEpicsToBreakDown([fresh, established], drafted).map((e) => e.key);
    expect(keys()).toEqual(["MEDI-1", "MEDI-2"]);
    expect(keys(["MEDI-2"])).toEqual(["MEDI-1"]);
  });

  it("GivenAnAutoPlannedProject_WhenRead_ThenItsEpicsAreNoManualTask", () => {
    const fresh = roadmap([milestone("m1", "approved", ["MEDI-1"])], [epic("MEDI-1")]);
    expect(waitingEpicsToBreakDown([fresh], [], new Set(["medi"]))).toEqual([]);
  });
});
