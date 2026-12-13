import { describe, expect, it } from "vitest";
import type { ProjectPlan } from "@andy/contracts";
import { planApproveLabel } from "@/components/ProjectPlan";
import { plannedLabels, plannedMilestoneName } from "@/lib/setup-queries";

// AI-748: a plan that adopts existing milestones names new ones after the highest M<N>.
const item = (title: string, milestoneId?: string) => ({
  title,
  goal: "Goal.",
  doneWhen: ["Check"],
  slices: ["Slice"],
  ...(milestoneId ? { milestoneId } : {}),
});

const plan = (numberFrom?: number): ProjectPlan => ({
  status: "proposed",
  proposal: {
    summary: "S",
    milestones: [item("Ship it"), item("Board", "m4"), item("Steer")],
    questions: [],
  },
  proposedBy: "user:uid-1",
  proposedAt: "2026-12-10T00:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  reason: null,
  epicIds: [],
  answers: [],
  settled: [],
  ...(numberFrom === undefined ? {} : { numberFrom }),
});

const existing = [
  { id: "m0", name: "M0: Foundations" },
  { id: "m4", name: "M4: Epics + ticket board" },
  { id: "m12", name: "M12: Parallel agents" },
];

describe("planned milestone labels (AI-748)", () => {
  it("GivenExistingMilestones_WhenLabelled_ThenAdoptedKeepTheirNameAndNewOnesFollowTheHighest", () => {
    expect(plannedLabels(plan(), existing)).toEqual([
      { label: "M13: Ship it", adopted: false, parked: false },
      { label: "M4: Epics + ticket board", adopted: true, parked: false },
      { label: "M14: Steer", adopted: false, parked: false },
    ]);
    // Before the milestones load: no number rather than a wrong one.
    expect(plannedLabels(plan(), undefined).map((l) => l.label)).toEqual([
      "Ship it",
      "Board",
      "Steer",
    ]);
    const parked = existing.map((m) => (m.id === "m4" ? { ...m, status: "parked" } : m));
    expect(plannedLabels(plan(), parked)[1]?.parked).toBe(true);
  });

  it("GivenAnApprovedPlan_ThenItsOwnNumberWins_AndParkNamesMatch", () => {
    expect(plannedLabels(plan(20), existing)[2]!.label).toBe("M21: Steer");
    expect(plannedMilestoneName(plan(20), 2)).toBe("M21: Steer");
    expect(plannedMilestoneName(plan(20), 1)).toBeNull();
    expect(plannedMilestoneName(plan(), 0)).toBe("M1: Ship it");
  });

  it("GivenAdoptedItems_ThenTheButtonSaysWhatApprovalDoes", () => {
    expect(planApproveLabel([{}, {}])).toBe("Approve: create 2 epics");
    expect(planApproveLabel([{}, { milestoneId: "m4" }])).toBe(
      "Approve: create 1 epic, adopt 1 existing milestone",
    );
    expect(planApproveLabel([{ milestoneId: "a" }, { milestoneId: "b" }])).toBe(
      "Approve: adopt 2 existing milestones",
    );
  });
});
