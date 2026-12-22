import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { InFlightView } from "@andy/contracts";
import { IdleNote } from "@/pages/InFlightPage";

const view = (over: Partial<InFlightView>) => over as InFlightView;

describe("IdleNote", () => {
  it("GivenIdleCapWithFailingPrs_WhenRendered_ThenEachFailingPrIsLinked", () => {
    const failing = [101, 102].map((n) => ({
      ticketKey: `AI-${n}`,
      prNumber: n,
      prUrl: `https://github.com/o/r/pull/${n}`,
    }));
    const { container } = render(
      <IdleNote
        view={view({
          idle: "Auto-build is idle: cap",
          idleCap: { prs: 2, yourMerge: 0, running: 0, other: 0, tasks: 0, failing },
        })}
      />,
    );
    const note = within(container).getByTestId("idle-failing");
    const hrefs = Array.from(note.querySelectorAll("a")).map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(failing.map((f) => f.prUrl));
    expect(container.textContent).toContain("Auto-build is idle: cap");
  });

  it("GivenNoIdleAndTruncatedQueue_WhenRendered_ThenSaysWhyReadyTicketsWaitCouldntBeRead", () => {
    render(<IdleNote view={view({ idle: null, queueTruncated: true })} />);
    expect(screen.getByText("Why Ready tickets wait couldn't be read.")).toBeTruthy();
  });
});
