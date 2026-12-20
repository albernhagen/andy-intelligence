import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { InMemoryWatchdogQueue, type PlanChange } from "@andy/contracts";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/**
 * AI-896 (ADR-0300): approving a plan change with the task queue returns at once; the plan change
 * page shows the progress until the poll sees the queued callback finish, then reloads and kicks
 * auto-plan.
 */

const waiting: PlanChange = {
  status: "proposed",
  proposal: {
    overview: { what: "Runs by week.", why: "Andy plans weekly.", how: "One chart first." },
    summary: "Adds a milestone for weekly runs.",
    milestones: [
      {
        action: "add",
        milestoneId: null,
        name: "M2: Weekly runs",
        outcome: "Andy sees runs by week.",
        epics: [
          { title: "Weekly chart", outcome: "A chart of runs per week." },
          { title: "Weekly email", outcome: "A weekly email of runs." },
        ],
      },
    ],
    ticketsFor: { kind: "new" },
    tickets: [
      {
        title: "Chart route",
        type: "feature",
        size: "S",
        sizeReason: "One route.",
        body: "The chart's data.",
        acceptanceCriteria: ["When Andy opens the chart, the system shall show runs by week."],
        touches: [],
        blockedBy: [],
      },
    ],
    questions: [],
  },
  sections: [],
  answers: {},
  reason: null,
  proposedBy: "system",
  proposedAt: "2026-12-14T00:00:00.000Z",
  decidedBy: null,
  decidedAt: null,
  created: null,
  approvalLeaseUntil: null,
  updatedAt: "2026-12-14T00:00:00.000Z",
};

describe("a queued plan change approval on the web (AI-896)", () => {
  it("GivenAQueue_WhenAndyApproves_ThenProgressShowsUntilThePollSeesItFinishThenAutoPlanIsKicked", async () => {
    const autoPlanKicks: string[] = [];
    const h = renderApp("/", {
      watchdogQueue: new InMemoryWatchdogQueue(),
      beforeFetch: async (request: Request) => {
        if (request.method === "POST" && new URL(request.url).pathname.endsWith("/auto-plan"))
          autoPlanKicks.push(request.url);
      },
    });
    const project = await h.tracker.createProject({ name: "AI", key: "AI" });
    await h.tracker.updateProject(project.id, { planChange: waiting });
    await h.router.navigate({ to: `/p/${project.id}/plan` });

    await h.user.click(
      await screen.findByRole("button", { name: "Approve plan change" }, PAGE_LOAD),
    );

    expect(await screen.findByText("Approving in the background", {}, PAGE_LOAD)).toBeTruthy();
    expect(
      screen.getByText(/0 of 1 milestones, 0 of 2 epics, 0 of 1 tickets created/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Finish approval" })).toBeNull();
    expect(autoPlanKicks).toEqual([]);
    expect(await h.tracker.listTickets(project.id)).toEqual([]);

    expect(await h.deliverQueued(new Date(Date.now() + 60_000))).toEqual([200]);
    // The next poll sees it finish.
    await h.queryClient.invalidateQueries({ queryKey: ["plan-change"] });

    expect(await screen.findByText("Plan change approved", {}, PAGE_LOAD)).toBeTruthy();
    expect((await h.tracker.listTickets(project.id)).map((t) => t.title)).toEqual([
      "Weekly chart",
      "Weekly email",
      "Chart route",
    ]);
    await waitFor(() => expect(autoPlanKicks).toHaveLength(1));
  });
});
