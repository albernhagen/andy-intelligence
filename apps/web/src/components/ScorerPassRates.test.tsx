import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import type { DashboardWeek, ScorerPassRates as Rates, ScorerWeekRate } from "@andy/contracts";
import { ScorerPassRates } from "./ScorerPassRates";

/** AI-1258: a week the capped task read didn't reach shows "not read", never "No grades". */

const weeks = [
  { start: "2026-12-14T00:00:00.000Z" },
  { start: "2026-12-21T00:00:00.000Z" },
] as DashboardWeek[];

const NOT_READ = "Not all of this week's agent tasks were read: the read reached its cap";

const cells = (w: ScorerWeekRate[]) => {
  const scorers: Rates = {
    rates: [{ scorer: "efficiency", step: "build", weeks: w }],
    failed: [],
    failedTotal: 0,
  };
  render(<ScorerPassRates scorers={scorers} weeks={weeks} partial={new Set(["scorers"])} />);
  const row = screen.getAllByRole("row")[1]!;
  return within(row).getAllByRole("cell").slice(2);
};

describe("ScorerPassRates read cap", () => {
  it("GivenAWeekNotReadWithNoGrades_WhenRendered_ThenItShowsNotReadWithTheCapNote", () => {
    const [missed, read] = cells([
      { graded: 0, passed: 0, rate: null, read: false },
      { graded: 0, passed: 0, rate: null, read: true },
    ]);
    expect(missed!.textContent).toBe("not read");
    expect(missed!.textContent).not.toContain("No grades");
    expect(missed!.getAttribute("title")).toBe(NOT_READ);
    expect(read!.textContent).toBe("No grades");
    expect(read!.getAttribute("title")).toBeNull();
  });

  it("GivenAPartlyReadWeekWithGrades_WhenRendered_ThenTheTitleHasTheCountsAndTheCapNote", () => {
    const [partly, full] = cells([
      { graded: 4, passed: 3, rate: 0.75, read: false },
      { graded: 2, passed: 1, rate: 0.5, read: true },
    ]);
    expect(partly!.textContent).toBe("75%");
    expect(partly!.getAttribute("title")).toBe(`3 of 4 passed. ${NOT_READ}`);
    expect(full!.getAttribute("title")).toBe("1 of 2 passed");
  });
});
