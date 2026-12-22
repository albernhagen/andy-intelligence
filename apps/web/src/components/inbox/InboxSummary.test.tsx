import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { needsYouSummary, emptyRoutine } from "@andy/domain";
import { groupSectionId, InboxSummary } from "./InboxSummary";

const groups = { critical: 1, merge: 0, decide: 12, act: 3, security: 0, failed: 7, platform: 0 };
const summary = needsYouSummary({
  total: 23,
  byGroup: groups,
  byRoutine: { ...emptyRoutine(), not_ready: 12, could_not_start: 7 },
});

// AI-923: judgement first, routine clusters after, each a jump to its group in the list.
describe("InboxSummary", () => {
  it("GivenJudgementAndRoutineRows_WhenShown_ThenTwoLinesWithCountsLinkToTheirGroups", () => {
    render(<InboxSummary summary={summary} />);
    const region = screen.getByRole("region", { name: "Summary" });
    expect(region.textContent).toContain(
      "Needs your judgement 4 · 1 item blocking all work · 3 checks or steps for you",
    );
    expect(region.textContent).toContain(
      "Routine 19 · 12 tickets not ready to build · 7 tasks that couldn't start",
    );
    const link = screen.getByRole("link", { name: "12 tickets not ready to build" });
    expect(link.getAttribute("href")).toBe(`#${groupSectionId("decide")}`);
  });

  it("GivenALineClicked_WhenItsGroupIsListed_ThenItScrollsThere", () => {
    const target = document.createElement("section");
    target.id = groupSectionId("failed");
    target.scrollIntoView = vi.fn();
    document.body.appendChild(target);
    render(<InboxSummary summary={summary} />);
    fireEvent.click(screen.getByRole("link", { name: "7 tasks that couldn't start" }));
    expect(target.scrollIntoView).toHaveBeenCalled();
    target.remove();
  });

  it("GivenThePhoneQueue_WhenShown_ThenThePartsArePlainTextNotDeadLinks", () => {
    render(<InboxSummary summary={summary} linked={false} />);
    expect(screen.getByText("12 tickets not ready to build")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("GivenNothingWaiting_WhenShown_ThenNothing", () => {
    const { container } = render(
      <InboxSummary
        summary={needsYouSummary({
          total: 0,
          byGroup: { ...groups, critical: 0, merge: 0, decide: 0, failed: 0 },
          byRoutine: emptyRoutine(),
        })}
      />,
    );
    expect(container.innerHTML).toBe("");
  });

  it("GivenDoAll_WhenShown_ThenOnlyRoutineClustersOneActionSettlesGetAButton", () => {
    const onDoAll = vi.fn();
    render(<InboxSummary summary={summary} onDoAll={onDoAll} />);
    const buttons = screen.getAllByRole("button", { name: /^Do all/ });
    // Both routine clusters here have Do all; no judgement group (merges, blockers) has one.
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Do all: Refine again for 12 tickets not ready to build",
      "Do all: Start again for 7 tasks that couldn't start",
    ]);
    fireEvent.click(buttons[0]!);
    expect(onDoAll).toHaveBeenCalledWith("not_ready");
  });
});
