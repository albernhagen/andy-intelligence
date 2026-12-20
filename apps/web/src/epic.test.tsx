import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { NO_COST } from "@andy/contracts";
import { TicketService, syncEpicStages } from "@andy/domain";
import { renderApp } from "@/test/harness";
import { formatEpicRollup } from "@/components/EpicChildren";
import { noBuildEstimate } from "@/components/TicketCostLine";

const route = { harness: "claude-code", provider: "claude-sub", model: "sonnet" } as const;

/** The epic's child tickets in the ticket panel (AI-85: M4.1: Epic panel: children and roll-ups). */
describe("epic panel", () => {
  async function withEpic() {
    const harness = renderApp();
    const { tracker, runs } = harness;
    await tracker.createProject({ name: "AI", key: "AI" });
    const epic = await tracker.createTicket("ai", { title: "Epics", type: "epic" }, "andy");
    const first = await tracker.createTicket(
      "ai",
      { title: "Epic panel", type: "feature", size: "M", parentId: epic.id },
      "andy",
    );
    const outside = await tracker.createTicket("ai", { title: "Outside" }, "andy");
    const second = await tracker.createTicket(
      "ai",
      {
        title: "Board grouping",
        type: "feature",
        size: "S",
        parentId: epic.id,
        blockedBy: [first.id, outside.id],
      },
      "andy",
    );
    const dropped = await tracker.createTicket(
      "ai",
      { title: "Dropped", parentId: epic.id },
      "andy",
    );
    await tracker.updateTicket("ai", second.id, { fields: { rank: "0" } }, "andy");
    await tracker.updateTicket(
      "ai",
      first.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    await tracker.updateTicket(
      "ai",
      dropped.id,
      { stage: { to: "cancelled", forced: true, reason: null } },
      "andy",
    );
    const run = await runs.create({
      projectId: "ai",
      ticketId: first.id,
      step: "build",
      route,
      tier: null,
    });
    await runs.update(
      run.id,
      { status: "succeeded", costUsd: 2.5, endedAt: "2026-11-30T10:00:00.000Z" },
      ["queued"],
    );
    return { harness, epic, outside };
  }

  it("GivenAnEpic_WhenItsPanelOpens_ThenItsTicketsAreInDependencyOrderWithStageSizeAndOpenBlockers", async () => {
    const { harness, epic, outside } = await withEpic();
    await harness.router.navigate({ to: `/p/ai/t/${epic.key}` });

    const stories = await screen.findByRole("region", { name: "Tickets" });
    const items = await within(stories).findAllByRole("listitem");
    expect(items.map((li) => within(li).getAllByRole("link")[0]!.textContent)).toEqual([
      "AI-2: Epic panel",
      "AI-4: Board grouping",
      "AI-5: Dropped",
    ]);
    expect(within(items[0]!).getByText("Done")).toBeTruthy();
    expect(within(items[0]!).getByText("M")).toBeTruthy();
    // AI-637: the blocker's key is a link too.
    expect(within(items[1]!).getByText(/^Blocked by/).textContent).toBe(
      `Blocked by ${outside.key}`,
    );
    expect(within(items[1]!).getByRole("link", { name: outside.key })).toBeTruthy();
    expect(within(items[2]!).getByText("Cancelled")).toBeTruthy();
  });

  it("GivenAnEpic_WhenItsPanelOpens_ThenProgressExcludesCancelledAndCostIsSummed", async () => {
    const { harness, epic } = await withEpic();
    await harness.router.navigate({ to: `/p/ai/t/${epic.key}` });

    const progress = await screen.findByLabelText("Epic progress");
    expect(progress.textContent).toBe(
      "1 of 2 done · Cost so far: ~$2.50 subscription use at API prices ($0 paid)",
    );
  });

  it("GivenOpenTicketsWithNoEstimate_WhenItsPanelOpens_ThenItSaysWhyThereIsNoBuildEstimate", async () => {
    const { harness, epic } = await withEpic();
    await harness.router.navigate({ to: `/p/ai/t/${epic.key}` });

    // The open S ticket has no finished S tickets to go on.
    expect((await screen.findByLabelText("Epic build estimate")).textContent).toBe(
      "No build estimate yet: its open ticket has no size, or too few finished tickets of that size (3 needed) to go on.",
    );
  });

  it("GivenAnEpicWithOnlyItsOwnDraftingTask_WhenItsPanelOpens_ThenItSaysDraftingCostAndNoBuildEstimate", async () => {
    const harness = renderApp();
    const { tracker, runs } = harness;
    await tracker.createProject({ name: "MEDI", key: "MEDI" });
    const epic = await tracker.createTicket("medi", { title: "Docker", type: "epic" }, "andy");
    const run = await runs.create({
      projectId: "medi",
      ticketId: epic.id,
      step: "plan",
      route,
      tier: null,
    });
    await runs.update(
      run.id,
      { status: "succeeded", costUsd: 0.38, endedAt: "2026-12-04T10:00:00.000Z" },
      ["queued"],
    );
    await harness.router.navigate({ to: `/p/medi/t/${epic.key}` });

    expect((await screen.findByLabelText("Ticket cost")).textContent).toBe(
      "Drafting cost so far: ~$0.38 subscription use at API prices ($0 paid)",
    );
    expect((await screen.findByLabelText("Epic build estimate")).textContent).toMatch(
      /^No build estimate yet: this epic has no tickets\./,
    );
  });

  it("GivenEstimates_WhenNoBuildEstimateIsAsked_ThenOnlyAMissingOneHasAReason", () => {
    const none = {
      remainingLowUsd: 0,
      remainingHighUsd: 0,
      estimatedTickets: 0,
      unestimatedTickets: 0,
    };
    expect(noBuildEstimate({ ...none, estimatedTickets: 1, remainingHighUsd: 2 }, 3)).toBeNull();
    // Every ticket done: nothing left to build, nothing to explain.
    expect(noBuildEstimate(none, 3)).toBeNull();
    expect(noBuildEstimate({ ...none, unestimatedTickets: 2 }, 2)).toBe(
      "No build estimate yet: its open tickets have no size, or too few finished tickets of that size (3 needed) to go on.",
    );
  });

  it("GivenAFeature_WhenItsPanelOpens_ThenNoTicketsSection", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    const t = await harness.tracker.createTicket("ai", { title: "Plain", type: "feature" }, "andy");
    await harness.router.navigate({ to: `/p/ai/t/${t.key}` });

    await screen.findByRole("region", { name: "Questions" });
    expect(screen.queryByRole("region", { name: "Tickets" })).toBeNull();
  });

  it("GivenAPartialRollUp_WhenFormatted_ThenTheCostSaysPartial", () => {
    const line = formatEpicRollup({
      progress: { done: 3, total: 60 },
      cost: {
        ...NO_COST,
        subscriptionCostUsd: 12,
        estimatedCostUsd: 12,
        completedRuns: 40,
      },
      partial: true,
    });
    expect(line).toBe(
      "3 of 60 done · Cost so far: ~$12.00 subscription use at API prices ($0 paid), partial",
    );
  });

  it("GivenPaidAndSubscriptionCostWithTokens_WhenFormatted_ThenEachShowsApartWithTokens", () => {
    const line = formatEpicRollup({
      progress: { done: 2, total: 4 },
      cost: {
        paidCostUsd: 0.42,
        subscriptionCostUsd: 1.5,
        estimatedCostUsd: 1.92,
        tokensIn: 1_234_000,
        tokensOut: 34_000,
        completedRuns: 5,
        unknownRuns: 1,
      },
      partial: false,
    });
    expect(line).toBe(
      "2 of 4 done · Cost so far: $0.42 paid, ~$1.50 subscription use at API prices · 1.2M tokens in, 34K out · 1 agent task unknown",
    );
  });

  it("GivenOnlyPaidCost_WhenFormatted_ThenNoSubscriptionFigure", () => {
    const line = formatEpicRollup({
      progress: { done: 1, total: 1 },
      cost: { ...NO_COST, paidCostUsd: 0.4, estimatedCostUsd: 0.4, completedRuns: 1 },
      partial: false,
    });
    expect(line).toBe("1 of 1 done · Cost so far: $0.40 paid");
  });

  it("GivenOnlyUnknownCosts_WhenFormatted_ThenCostUnknown", () => {
    const line = formatEpicRollup({
      progress: { done: 0, total: 1 },
      cost: { ...NO_COST, estimatedCostUsd: 0, completedRuns: 2, unknownRuns: 2 },
      partial: false,
    });
    expect(line).toBe("0 of 1 done · Cost unknown");
  });
});

/** ADR-0164 (AI-404): an epic's state follows its tickets, so its panel has no moves. */
describe("epic state follows its tickets", () => {
  async function openEpic({ needsCheck = false, childDone = false, e2e = false } = {}) {
    const harness = renderApp();
    const { tracker } = harness;
    // Seeds write as the app does, so the epic's stage follows its tickets.
    const service = new TicketService(syncEpicStages(tracker));
    await tracker.createProject({ name: "AI", key: "AI", ...(e2e ? { repos: ["o/r"] } : {}) });
    // AI-858: with an e2e command, a finished epic waits for its e2e run in Ready for review.
    if (e2e) await tracker.updateProject("ai", { buildEnabled: true, e2eCommand: "pnpm e2e" });
    const epic = await service.create("ai", { title: "Epics", type: "epic", needsCheck }, "andy");
    const child = await service.create("ai", { title: "Child", parentId: epic.id }, "andy");
    if (childDone) await service.move("ai", child.id, "done", "andy", { force: true });
    await harness.router.navigate({ to: `/p/ai/t/${epic.key}` });
    const panel = await screen.findByRole("dialog", { name: new RegExp(`^${epic.key}: `) });
    return { harness, epic, panel };
  }

  it("GivenAnOpenEpic_WhenItsPanelOpens_ThenItSaysItsStateFollowsItsTicketsWithNoMoves", async () => {
    const { panel } = await openEpic();

    const next = within(panel).getByRole("region", { name: "Next" });
    expect(within(next).getByText(/Its state follows its tickets/)).toBeTruthy();
    expect(within(next).queryByRole("button", { name: /^Move/ })).toBeNull();
    expect(await within(panel).findByText("Not started · follows its tickets")).toBeTruthy();
  });

  it("GivenAnEpic_WhenAndyTurnsOnNeedsYourCheck_ThenItIsSaved", async () => {
    const { harness, epic, panel } = await openEpic();

    await harness.user.click(within(panel).getByRole("switch", { name: /Needs your check/ }));

    await expect
      .poll(async () => (await harness.tracker.getTicket("ai", epic.id))?.needsCheck)
      .toBe(true);
  });

  it("GivenACheckedEpicWhoseTicketsAreDone_WhenAndyClicksCloseEpic_ThenItIsDone", async () => {
    const { harness, epic, panel } = await openEpic({ needsCheck: true, childDone: true });

    expect(await within(panel).findByText(/^Waiting for your check/)).toBeTruthy();
    await harness.user.click(within(panel).getByRole("button", { name: "Close epic" }));

    await expect
      .poll(async () => (await harness.tracker.getTicket("ai", epic.id))?.stage)
      .toBe("done");
  });

  it("GivenAnEpicWaitingForItsE2eRunWithoutNeedsCheck_WhenAndyClicksCloseEpic_ThenItIsDone", async () => {
    const { harness, epic, panel } = await openEpic({ childDone: true, e2e: true });

    expect((await harness.tracker.getTicket("ai", epic.id))?.needsCheck).toBe(false);
    expect((await harness.tracker.getTicket("ai", epic.id))?.stage).toBe("ready_for_review");
    await harness.user.click(await within(panel).findByRole("button", { name: "Close epic" }));

    await expect
      .poll(async () => (await harness.tracker.getTicket("ai", epic.id))?.stage)
      .toBe("done");
  });

  it("GivenACheckedEpicWhoseTicketsAreDone_WhenAndyClicksTheStripsButton_ThenItIsDone", async () => {
    const { harness, epic, panel } = await openEpic({ needsCheck: true, childDone: true });

    // AI-909: the workflow strip's one filled button closes the epic in place.
    const strip = await within(panel).findByRole("region", { name: "Workflow" });
    await harness.user.click(
      within(strip).getByRole("button", { name: "Check it and move it to Done" }),
    );

    await expect
      .poll(async () => (await harness.tracker.getTicket("ai", epic.id))?.stage)
      .toBe("done");
  });
});
