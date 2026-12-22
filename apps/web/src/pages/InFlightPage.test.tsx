import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import type { InFlightView } from "@andy/contracts";
import { IdleNote } from "@/pages/InFlightPage";

const view = (over: Partial<InFlightView>) => over as InFlightView;

describe("IdleNote", () => {
  it("GivenIdleOnTheOpenPrCap_WhenRendered_ThenShowsTheIdleLine", () => {
    const { container } = render(
      <IdleNote
        view={view({
          idle: "Auto-build is idle: cap",
          idleCap: { prs: 2, yourMerge: 1, notJudged: 1, tasks: 0 },
        })}
      />,
    );
    expect(container.textContent).toBe("Auto-build is idle: cap");
  });

  it("GivenNoIdleAndTruncatedQueue_WhenRendered_ThenSaysWhyReadyTicketsWaitCouldntBeRead", () => {
    render(<IdleNote view={view({ idle: null, queueTruncated: true })} />);
    expect(screen.getByText("Why Ready tickets wait couldn't be read.")).toBeTruthy();
  });
});
