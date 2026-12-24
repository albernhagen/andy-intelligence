import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTO_PLAN_LIMITS } from "@andy/contracts";
import { AutoPlanHolds, EpicsToBreakDown } from "./FirstStories";

/** AI-430: an empty board and the inbox say where the first stories come from. */

const roadmap = vi.hoisted<{ data: unknown; asked: unknown[] }>(() => ({
  data: undefined,
  asked: [],
}));
vi.mock("@/lib/roadmap", () => ({
  useRoadmap: (projectId: string | undefined) => {
    roadmap.asked.push(projectId);
    return { data: roadmap.data };
  },
}));
const projects = vi.hoisted(() => ({ data: [] as unknown[] }));
vi.mock("@/lib/queries", () => ({
  useProjects: () => ({ data: projects.data }),
  // AI-721: no Autopilot log here, so no "Why you" line.
  useAutopilot: () => ({ data: undefined }),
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
  projects.data = [];
});

const recent = () => new Date(Date.now() - 60 * 60_000).toISOString();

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

  it("GivenAutoPlanOn_WhenRendered_ThenItsEpicsAreNoManualTask", () => {
    // AI-546: auto-plan drafts them on its own.
    roadmap.data = project("approved", 0);
    projects.data = [{ id: "medi", key: "MEDI", autoPlan: true, autoPlanState: null }];
    render(<EpicsToBreakDown projectId="medi" />);
    expect(screen.queryByRole("region", { name: "Epics to break down" })).toBeNull();
  });

  it("GivenAutoPlanHeldByItsCap_WhenRendered_ThenTheNoticeAndTheEpicsShow", () => {
    roadmap.data = project("approved", 0);
    const at = recent();
    projects.data = [
      {
        id: "medi",
        key: "MEDI",
        autoPlan: true,
        autoPlanState: { starts: [{ target: "breakdown:x", at }], held: { at, waiting: 2 } },
      },
    ];
    render(
      <>
        <AutoPlanHolds projectId="medi" />
        <EpicsToBreakDown projectId="medi" />
      </>,
    );
    const notice = screen.getByRole("region", { name: "Auto-plan cap reached" });
    expect(
      within(notice).getByText(
        new RegExp(`2 drafts wait for the daily cap of ${AUTO_PLAN_LIMITS.perDay}`),
      ),
    ).toBeTruthy();
    expect(within(notice).getByText(/Resumes after/)).toBeTruthy();
    expect(screen.getByRole("region", { name: "Epics to break down" })).toBeTruthy();
  });
});
