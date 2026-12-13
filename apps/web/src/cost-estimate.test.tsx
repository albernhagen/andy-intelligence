import { describe, expect, it } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import {
  formatRemaining,
  formatRemainingShort,
  formatTicketEstimate,
} from "@/components/TicketCostLine";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-457: what unfinished work is likely to cost, from finished tickets of the same size. */
describe("cost estimate lines (AI-457)", () => {
  const remaining = {
    remainingLowUsd: 12,
    remainingHighUsd: 30,
    estimatedTickets: 4,
    unestimatedTickets: 2,
  };

  it("GivenARemainingRange_WhenFormatted_ThenTheRangeAndWhatItCoversShow", () => {
    expect(formatRemaining(remaining)).toBe(
      "Est. to build: $12.00 to $30.00 (4 tickets; 2 not estimated)",
    );
    expect(formatRemainingShort(remaining)).toBe("~$12.00 to $30.00 to build");
    expect(
      formatRemaining({
        ...remaining,
        remainingLowUsd: 30,
        estimatedTickets: 1,
        unestimatedTickets: 0,
      }),
    ).toBe("Est. to build: $30.00 (1 ticket)");
  });

  it("GivenNothingEstimated_WhenFormatted_ThenNoLine_NeverZeroDollars", () => {
    const none = { ...remaining, remainingLowUsd: 0, remainingHighUsd: 0, estimatedTickets: 0 };

    expect(formatRemaining(none)).toBeNull();
    expect(formatRemainingShort(none)).toBeNull();
  });

  it("GivenASizesRange_WhenFormattedForATicket_ThenItSaysWhereTheRangeComesFrom", () => {
    const range = { lowUsd: 1.2, highUsd: 3.4, samples: 12 };

    expect(formatTicketEstimate({ ...range, from: "all" }, "M")).toBe(
      "Est. to build: $1.20 to $3.40, from 12 finished M tickets in all projects",
    );
    expect(formatTicketEstimate({ ...range, from: "project" }, "S")).toBe(
      "Est. to build: $1.20 to $3.40, from 12 finished S tickets in this project",
    );
  });
});

describe("cost estimates on the screens (AI-457)", () => {
  async function seeded() {
    const harness = renderApp();
    const { tracker, milestones, costedRuns: runs } = harness;
    await tracker.createProject({ name: "AI", key: "AI" });
    await milestones.create({
      id: "m1",
      projectId: "ai",
      name: "M1",
      outcome: "Estimates show",
      order: 1,
      status: "approved",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const epic = await tracker.createTicket("ai", { title: "Epic", type: "epic" }, "andy");
    await tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m1" } }, "andy");
    const sized = async (title: string, size: "S" | "M" | null) => {
      const t = await tracker.createTicket("ai", { title, parentId: epic.id }, "andy");
      if (size) await tracker.updateTicket("ai", t.id, { fields: { size } }, "andy");
      return t;
    };
    for (const costUsd of [1, 2, 3]) {
      const t = await sized(`Done ${costUsd}`, "M");
      const run = await runs.create({
        projectId: "ai",
        ticketId: t.id,
        step: "refine",
        route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
        tier: null,
      });
      await runs.update(
        run.id,
        {
          status: "succeeded",
          endedAt: "2026-12-01T10:00:00.000Z",
          costUsd,
          usage: {
            inputTokens: 1000,
            outputTokens: 100,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            turns: 1,
            wallMs: 1000,
          },
        },
        ["queued"],
      );
      await tracker.updateTicket(
        "ai",
        t.id,
        { stage: { to: "done", forced: true, reason: null } },
        "andy",
      );
    }
    const medium = await sized("Next medium", "M");
    const small = await sized("Next small", "S");
    const unsized = await sized("No size", null);
    return { harness, medium, small, unsized };
  }

  it("GivenFinishedTicketsOfASize_WhenTheRoadmapOpens_ThenTheMilestoneAndItsEpicSayWhatIsLeft", async () => {
    const { harness } = await seeded();

    await harness.router.navigate({ href: "/p/ai/board/plan" });
    await screen.findByRole("heading", { name: "Board" }, PAGE_LOAD);

    await waitFor(() =>
      expect(document.querySelector("li[data-milestone='m1'] [data-remaining]")?.textContent).toBe(
        "~$1.50 to $2.50 to build",
      ),
    );
    // One M ticket is estimated; the S one has no finished S tickets to go on.
    expect(
      document.querySelector("li[data-milestone='m1'] [data-remaining]")?.getAttribute("title"),
    ).toBe(
      "Est. to build: $1.50 to $2.50 (1 ticket; 2 not estimated). At API prices, from finished tickets of the same size.",
    );
  });

  it("GivenAMilestone_WhenItsPageOpens_ThenTheEstimateLineShows", async () => {
    const { harness } = await seeded();

    await harness.router.navigate({ href: "/p/ai/m/m1" });

    expect(
      (await screen.findByLabelText("Estimate for M1", undefined, PAGE_LOAD)).textContent,
    ).toBe(
      "Est. to build: $1.50 to $2.50 (1 ticket; 2 not estimated), from finished tickets of the same size at API prices",
    );
  });

  it("GivenAnUnfinishedTicket_WhenItsPanelOpens_ThenItsSizesRangeShows_AndNoneWithTooFewFinished", async () => {
    const { harness, medium, small } = await seeded();

    await harness.router.navigate({ href: `/p/ai/t/${medium.key}` });
    expect(
      (await screen.findByLabelText("Ticket cost estimate", undefined, PAGE_LOAD)).textContent,
    ).toBe("Est. to build: $1.50 to $2.50, from 3 finished M tickets in this project");

    await harness.router.navigate({ href: `/p/ai/t/${small.key}` });
    await screen.findByText("Next small", undefined, PAGE_LOAD);
    await waitFor(() => expect(screen.queryByLabelText("Ticket cost estimate")).toBeNull());
  });

  it("GivenATicketWithNoSize_WhenItsPanelOpens_ThenTheRoadmapIsNotRead", async () => {
    const { harness, unsized } = await seeded();

    await harness.router.navigate({ href: `/p/ai/t/${unsized.key}` });
    await screen.findAllByText("No size", undefined, PAGE_LOAD);

    expect(screen.queryByLabelText("Ticket cost estimate")).toBeNull();
    expect(
      harness.queryClient.getQueryCache().find({ queryKey: ["roadmap", "ai"] }),
    ).toBeUndefined();
  });
});
