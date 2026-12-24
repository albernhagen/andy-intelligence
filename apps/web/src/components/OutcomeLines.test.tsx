import { render, screen } from "@testing-library/react";
import type { DashboardWeek, OutcomeNumber, WeekOutcomes } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { OutcomeLines } from "./OutcomeLines";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: React.ReactNode }) => <a>{children}</a>,
}));

const n = (value: number): OutcomeNumber => ({ value, gap: null });

/** An answer cached before AI-1198 still carries `no_source` for the bugs row. */
const outcomes: WeekOutcomes = {
  cleanMergeShare: n(1),
  fixTasksPerPr: n(0),
  postDeployFailures: n(0),
  bugsFromMerged: { value: null, gap: "no_source" },
  reverts: n(0),
  readyToMergedHours: n(2),
  costPerMerged: n(1),
};

describe("OutcomeLines", () => {
  it("GivenACachedNoSourceGap_WhenRendered_ThenItDoesNotClaimBugsHaveNoSourceLink", () => {
    const week = { start: "2026-12-14T00:00:00.000Z", outcomes } as unknown as DashboardWeek;
    render(<OutcomeLines lines={[{ projectId: "ai", key: "AI", weeks: [week] }]} />);
    expect(screen.getByText("Unavailable: not read yet")).toBeTruthy();
    expect(screen.getByText(/older saved answer/)).toBeTruthy();
    expect(screen.queryByText(/no link to the ticket it came from/)).toBeNull();
  });
});
