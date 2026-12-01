import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EpicsToBreakDown } from "./FirstStories";

/** AI-430: an empty board and the inbox say where the first stories come from. */

const roadmap = vi.hoisted(() => ({ data: undefined as unknown, asked: [] as unknown[] }));
vi.mock("@/lib/roadmap", () => ({
  useRoadmap: (projectId: string | undefined) => {
    roadmap.asked.push(projectId);
    return { data: roadmap.data };
  },
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, params }: { children: unknown; params: Record<string, string> }) => (
    <a href={`/${Object.values(params).join("/")}`}>{children as string}</a>
  ),
}));

const project = (status: string, total: number) => ({
  projects: [
    {
      projectId: "medi",
      milestones: [{ id: "m1", name: "Core", status, done: false, epicKeys: ["MEDI-1", "MEDI-2"] }],
      epics: [
        { key: "MEDI-1", title: "Sign in", stage: "backlog", progress: { total } },
        { key: "MEDI-2", title: "Log a dose", stage: "backlog", progress: { total: 0 } },
      ],
    },
  ],
});

afterEach(() => {
  cleanup();
  roadmap.asked.length = 0;
});

describe("EpicsToBreakDown", () => {
  it("GivenEmptyEpics_WhenRendered_ThenEachIsListedExceptOnesWithADraftWaiting", () => {
    roadmap.data = project("approved", 0);
    render(<EpicsToBreakDown projectId="medi" skipKeys={["MEDI-2"]} />);
    const section = screen.getByRole("region", { name: "Epics to break down" });
    expect(within(section).getAllByRole("link")).toHaveLength(1);
    expect(within(section).getByText(/Sign in/)).toBeTruthy();
    expect(within(section).getByText(/press Draft tickets/)).toBeTruthy();
  });

  it("GivenAnEstablishedProjectWithAnEmptyEpic_WhenRendered_ThenNothing", () => {
    // Adversarial review: a placeholder epic in a project that has stories is not Needs-you.
    roadmap.data = project("approved", 3);
    render(<EpicsToBreakDown projectId="medi" />);
    expect(screen.queryByRole("region", { name: "Epics to break down" })).toBeNull();
  });

  it("GivenNothingToBreakDown_WhenRendered_ThenNothing", () => {
    roadmap.data = project("parked", 0);
    render(<EpicsToBreakDown projectId="medi" />);
    expect(screen.queryByRole("region", { name: "Epics to break down" })).toBeNull();
  });
});
