import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { NO_COST } from "@andy/contracts";
import { TicketService, syncEpicStages } from "@andy/domain";
import { renderApp } from "@/test/harness";
import { formatEpicRollup } from "@/components/EpicChildren";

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
    expect(items.map((li) => within(li).getByRole("link").textContent)).toEqual([
      "AI-2: Epic panel",
      "AI-4: Board grouping",
      "AI-5: Dropped",
    ]);
    expect(within(items[0]!).getByText("Done")).toBeTruthy();
    expect(within(items[0]!).getByText("M")).toBeTruthy();
    expect(within(items[1]!).getByText(`Blocked by ${outside.key}`)).toBeTruthy();
    expect(within(items[2]!).getByText("Cancelled")).toBeTruthy();
  });

  it("GivenAnEpic_WhenItsPanelOpens_ThenProgressExcludesCancelledAndCostIsSummed", async () => {
    const { harness, epic } = await withEpic();
    await harness.router.navigate({ to: `/p/ai/t/${epic.key}` });

    const progress = await screen.findByLabelText("Epic progress");
    expect(progress.textContent).toBe("1 of 2 done · Cost ~$2.50 subscription (estimate)");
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
    expect(line).toBe("3 of 60 done · Cost ~$12.00 subscription (estimate), partial");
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
      "2 of 4 done · Cost $0.42 paid, ~$1.50 subscription (estimate) · 1.2M tokens in, 34K out · 1 agent task unknown",
    );
  });

  it("GivenOnlyPaidCost_WhenFormatted_ThenNoSubscriptionFigure", () => {
    const line = formatEpicRollup({
      progress: { done: 1, total: 1 },
      cost: { ...NO_COST, paidCostUsd: 0.4, estimatedCostUsd: 0.4, completedRuns: 1 },
      partial: false,
    });
    expect(line).toBe("1 of 1 done · Cost $0.40 paid");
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
  async function openEpic({ needsCheck = false, childDone = false } = {}) {
    const harness = renderApp();
    const { tracker } = harness;
    // Seeds write as the app does, so the epic's stage follows its tickets.
    const service = new TicketService(syncEpicStages(tracker));
    await tracker.createProject({ name: "AI", key: "AI" });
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
});
