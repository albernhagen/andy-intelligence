import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import type { Ticket } from "@andy/contracts";
import { readyStory, renderApp } from "@/test/harness";

/**
 * AI-1000: a not_ready ticket held back by a held question (a gap a question cap turned into an
 * assumption) points at that question with Accept, not at the refine chat, which can't settle it.
 */

const AT = "2026-12-20T00:00:00.000Z";

const held = (id: string) => ({
  id,
  text: "Guard: refuse on configured projects.",
  question: "Should the tool refuse, or read the config?",
  options: [],
  cost: "direction" as const,
  confidence: "unsure" as const,
  demotedBy: "daily_cap" as const,
  runId: "r1",
  status: "assumed" as const,
  questionId: null,
  answeredAt: null,
  settledBy: null,
  createdAt: AT,
  context: null,
  choices: [],
  recommendation: { answer: "Refuse on configured projects", reason: "No new credential." },
});

async function openNotReady(fields: Partial<Ticket> = {}) {
  const h = renderApp();
  await h.tracker.createProject({ name: "AI", key: "AI" });
  const ticket = await h.service.create("ai", readyStory, "andy");
  await h.tracker.updateTicket(
    "ai",
    ticket.id,
    {
      fields: {
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "not_ready", note: "n", at: AT },
        dorStatus: "not_met",
        upNextRank: "0000000001",
        refineAssumptions: [held("r1-a1")],
        ...fields,
      },
    },
    "system",
  );
  await h.router.navigate({ to: `/p/ai/t/${ticket.key}` });
  const panel = await screen.findByRole("dialog", { name: /^AI-1: / });
  const why = await within(panel).findByRole("region", { name: "Why it needs you" });
  return { h, ticket, panel, why };
}

describe("not_ready points at its held question (AI-1000)", () => {
  it("GivenOnlyAHeldQuestionMissing_WhenAccepted_ThenTheTicketLeavesNeedsYouForReady", async () => {
    const { h, ticket, panel, why } = await openNotReady();
    expect(within(why).getByText("A held question keeps it out of Ready")).toBeTruthy();
    const list = within(why).getByRole("list", { name: "Held questions" });
    expect(within(list).getByText("Refuse on configured projects")).toBeTruthy();
    expect(within(why).queryByRole("link", { name: "Refine with Claude" })).toBeNull();
    await h.user.click(within(why).getByRole("button", { name: "Accept the recommendation" }));
    await waitFor(async () => {
      const t = await h.tracker.getTicket("ai", ticket.id);
      expect(t).toMatchObject({ needsAttention: false, stage: "ready", dorStatus: "met" });
    });
    await waitFor(() =>
      expect(within(panel).queryByRole("region", { name: "Why it needs you" })).toBeNull(),
    );
  });

  // AI-1008: the reason once, in the box; no grey checklist line, no cause in the status line.
  it("GivenANotReadyTicket_WhenThePanelOpens_ThenItsReasonShowsOnceInTheBoxWithOnePrimary", async () => {
    const { panel, why } = await openNotReady({ sizeReason: null });
    expect(within(panel).getByRole("status", { name: "Status" }).textContent).toBe(
      "Waiting for you: 1 held question",
    );
    expect(within(panel).queryByLabelText("Ready checklist missing")).toBeNull();
    expect(within(panel).queryByText(/Ready checklist still misses/)).toBeNull();
    expect(why.querySelectorAll("button.bg-primary, a.bg-primary")).toHaveLength(1);
    expect(why.textContent).toContain(
      "Held by the project's daily question cap: it is asked when the cap allows.",
    );
    expect(panel.textContent).not.toMatch(/\(s\)|criterion\/criteria|EARS/);
  });

  it("GivenFieldsMissingToo_WhenThePanelOpens_ThenRefineWithClaudeLeadsAndTheQuestionIsListed", async () => {
    const { why } = await openNotReady({ sizeReason: null });
    expect(within(why).getByRole("link", { name: "Refine with Claude" })).toBeTruthy();
    const list = within(why).getByRole("list", { name: "Held questions" });
    expect(within(list).getByRole("button", { name: "Accept" })).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Ask me instead" })).toBeTruthy();
  });
});
