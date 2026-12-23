import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { MarkDoneButton } from "@/components/roadmap/RoadmapParts";
import { renderApp } from "@/test/harness";

/** The hand "Mark done" control (AI-783): who sees it, and what a click sends. */

type Status = "approved" | "parked" | "not_reviewed";
const show = (status: Status, epicCount: number, markedDone?: boolean) =>
  renderApp("/", {
    ui: (
      <MarkDoneButton
        projectId="ai"
        epicCount={epicCount}
        milestone={{ id: "m0", name: "M0: Foundations", status, markedDone }}
      />
    ),
  });

describe("MarkDoneButton", () => {
  it("GivenAnApprovedMilestoneWithNoEpics_WhenShown_ThenItOffersMarkDone", () => {
    show("approved", 0);
    expect(screen.getByRole("button", { name: "Mark M0: Foundations done" })).toBeTruthy();
  });

  it("GivenAMilestoneWithEpicsOrNotApproved_WhenShown_ThenThereIsNoButton", () => {
    show("approved", 2);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("GivenAParkedMilestoneThatIsNotMarked_WhenShown_ThenThereIsNoButton", () => {
    show("parked", 0);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("GivenAMarkedMilestoneThatIsParked_WhenShown_ThenItOffersUnmark", () => {
    show("parked", 0, true);
    expect(screen.getByRole("button", { name: "Unmark M0: Foundations done" })).toBeTruthy();
  });
});
