import { describe, expect, it } from "vitest";
import { screen } from "@testing-library/react";
import { NO_COST } from "@andy/contracts";
import { formatCostShort, formatCostTotals } from "@/components/TicketCostLine";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-456: cost on board cards and the roll-up lines the roadmap and milestone page share. */
describe("cost roll-up lines (AI-456)", () => {
  const totals = { ...NO_COST, tokensIn: 1_234_000, tokensOut: 34_000, completedRuns: 3 };

  it("GivenPaidAndSubscriptionCost_WhenFormatted_ThenEachShowsApart_AndTheShortFormMarksTheEstimate", () => {
    const t = { ...totals, paidCostUsd: 0.42, subscriptionCostUsd: 1.5, unknownRuns: 1 };

    expect(formatCostTotals(t)).toBe(
      "Cost so far: $0.42 paid, ~$1.50 subscription use at API prices · 1.2M tokens in, 34K out · 1 agent task unknown",
    );
    expect(formatCostShort(t)).toBe("$0.42 paid + ~$1.50 so far");
  });

  it("GivenOnlySubscriptionOrOnlyPaidCost_WhenShort_ThenOnlyThatOneShows", () => {
    expect(formatCostShort({ ...totals, subscriptionCostUsd: 2 })).toBe("~$2.00 so far");
    expect(formatCostShort({ ...totals, paidCostUsd: 3 })).toBe("$3.00 paid so far");
  });

  it("GivenNoKnownCost_WhenFormatted_ThenUnknown_NeverZeroDollars", () => {
    const t = { ...NO_COST, completedRuns: 2, unknownRuns: 2 };

    expect(formatCostShort(t)).toBe("Cost unknown");
    expect(formatCostTotals(t, true)).toBe("Cost unknown · 2 agent tasks unknown");
  });

  it("GivenAPartialRollUp_WhenFormatted_ThenItSaysPartial", () => {
    expect(formatCostTotals({ ...NO_COST, subscriptionCostUsd: 12, completedRuns: 4 }, true)).toBe(
      "Cost so far: ~$12.00 subscription use at API prices ($0 paid), partial",
    );
  });
});

describe("board card cost (AI-456)", () => {
  it("GivenATicketWithAFinishedAgentTask_WhenTheBoardOpens_ThenItsCardShowsTheCost_AndOthersNone", async () => {
    const harness = renderApp();
    const { tracker, costedRuns: runs } = harness;
    await tracker.createProject({ name: "AI", key: "AI" });
    const costed = await tracker.createTicket("ai", { title: "Costed", type: "feature" }, "andy");
    const quiet = await tracker.createTicket("ai", { title: "Quiet", type: "feature" }, "andy");
    const run = await runs.create({
      projectId: "ai",
      ticketId: costed.id,
      step: "refine",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: null,
    });
    await runs.update(
      run.id,
      {
        status: "succeeded",
        endedAt: "2026-12-01T10:00:00.000Z",
        costUsd: 1.5,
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

    await harness.router.navigate({ href: "/p/ai" });
    await screen.findByText("Costed", undefined, PAGE_LOAD);

    const card = (key: string) => document.querySelector(`[data-ticket="${key}"]`)!;
    expect(card(costed.key).querySelector("[data-card-cost]")?.textContent).toBe("~$1.50 so far");
    expect(card(costed.key).querySelector("[data-card-cost]")?.getAttribute("title")).toBe(
      "Cost so far: ~$1.50 subscription use at API prices ($0 paid) · 1K tokens in, 100 out",
    );
    expect(card(quiet.key).querySelector("[data-card-cost]")).toBeNull();
  });
});
