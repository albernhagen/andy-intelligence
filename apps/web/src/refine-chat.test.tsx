import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { InMemoryChatModel } from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-436: refining a ticket in a chat with Claude on its panel, over the real API in-process. */

const REPO = "albernhagen/andy-intelligence";
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const gap = (question: string, cost: string) => ({
  question,
  assumption: "Monday, as the brief says.",
  context: "The weekly email needs a day. Nothing sends one today. The build schedules it.",
  options: [
    { label: "Monday", consequence: "Matches the brief." },
    { label: "Sunday", consequence: "A day earlier." },
  ],
  recommendation: { answer: "Monday", reason: "The brief says so." },
  cost,
  confidence: "sure",
});
const proposal = (gaps: object[], size = "M") => ({
  summary: "Email weekly totals on a schedule.",
  type: "feature",
  size,
  sizeReason: "A job and a template.",
  risk: "low",
  riskReason: "One area.",
  confidence: "medium",
  confidenceReason: "The day is a guess.",
  productImpact: "low",
  productImpactReason: "no user notices it",
  architectureImpact: "low",
  architectureImpactReason: "inside one component",
  outOfScope: ["Push notifications"],
  touches: ["apps/api/src/email.ts"],
  body: null,
  acceptanceCriteria: ["WHEN it is Monday 07:00 the system shall email last week's totals"],
  gaps,
});

async function page(chatModel?: InMemoryChatModel, upNext = true) {
  const harness = renderApp("/", { githubConnected: true, chatModel });
  // Project AI: its Claude API provider is always on, so chat is on whenever a model is wired.
  await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  harness.codeHost.files.set(BRIEF_PATH, "# Project brief");
  const ticket = async (title: string, inUpNext: boolean) => {
    const made = await harness.tracker.createTicket(
      "ai",
      { title, body: "Runners forget to look.", size: "L" },
      "andy",
    );
    if (inUpNext) {
      await harness.tracker.updateTicket(
        "ai",
        made.id,
        { fields: { upNextRank: "a0", upNextAt: "2026-12-01T00:00:00.000Z" } },
        "andy",
      );
    }
    return made;
  };
  const first = await ticket("Weekly email", upNext);
  const second = await ticket("Share a run", true);
  await harness.router.navigate({ href: `/p/ai/t/${first.key}` });
  await screen.findByRole("heading", { name: new RegExp(first.key) }, PAGE_LOAD);
  return { ...harness, first, second };
}

describe("refine chat", () => {
  it("GivenChatOn_WhenAndyRefinesAndAnswersInPlace_ThenTheProposalUpdatesAndTheTicketIsUntouched", async () => {
    const model = new InMemoryChatModel({
      chunks: ["One thing to settle."],
      usage,
      toolInput: proposal([gap("Which day should the email go out?", "direction")]),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Refine chat" });
    await harness.user.click(within(form).getByRole("button", { name: "Refine with Claude" }));

    const proposed = await screen.findByRole("region", { name: "Proposal so far" });
    expect(within(proposed).getByText("Email weekly totals on a schedule.")).toBeTruthy();
    // Andy's own size is L: the proposal says what it would replace.
    expect(within(proposed).getByText("(now L)")).toBeTruthy();
    expect(within(proposed).getByText(/Monday 07:00/)).toBeTruthy();
    // AI-1047: applying writes both impacts, so the card shows them with their reasons.
    expect(within(proposed).getByText("Product impact")).toBeTruthy();
    expect(within(proposed).getByText("no user notices it")).toBeTruthy();
    expect(within(proposed).getByText("Architecture impact")).toBeTruthy();
    expect(within(proposed).getByText("inside one component")).toBeTruthy();
    expect(screen.getByText("One thing to settle.")).toBeTruthy();
    expect(model.calls[0]!.messages[0]!.content.endsWith("Andy:\nRefine this ticket.")).toBe(true);
    expect(
      screen.getByText(
        /up to 1 would be asked as a question on the ticket \(fewer if its question caps/,
      ),
    ).toBeTruthy();

    // AI-911: the gap's own answer box starts with Claude's recommendation, so accepting it is
    // one click on Send; the answer goes with its question.
    // AI-950: with a gap open, sending the answers leads; Apply waits.
    expect(screen.queryByText("Nothing left to ask.")).toBeNull();
    const box = screen.getByLabelText<HTMLTextAreaElement>("1. Which day should the email go out?");
    expect(box.value).toBe("Monday, as the brief says.");
    model.answer = { chunks: ["Settled."], usage, toolInput: proposal([], "S") };
    await harness.user.click(screen.getByRole("button", { name: "Send answers" }));
    await waitFor(() => expect(screen.queryByText("What Claude would have to guess")).toBeNull());
    // AI-950: nothing left to ask, so the panel says the ticket hasn't changed and Apply leads.
    expect(screen.getByText("Nothing left to ask.").parentElement!.textContent).toMatch(
      /The ticket hasn't changed yet: press Apply to the ticket/,
    );
    expect(screen.getByRole("button", { name: "Apply to the ticket" }).className).toMatch(
      /\bbg-primary\b/,
    );
    expect(screen.getByRole("button", { name: "Send to Claude" }).className).not.toMatch(
      /\bbg-primary\b/,
    );
    expect(model.calls[1]!.messages[2]!.content).toContain(
      "Andy:\n1. Which day should the email go out?\nAnswer: Monday, as the brief says.",
    );
    expect(await harness.tracker.getTicket("ai", harness.first.id)).toMatchObject({
      size: "L",
      acceptanceCriteria: [],
    });

    await harness.user.click(screen.getByRole("button", { name: "Start over" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Proposal so far" })).toBeNull(),
    );
    expect((await harness.tracker.getProject("ai"))!.refineChat).toBeNull();
  });

  it("GivenAProposal_WhenAndyApplies_ThenTheTicketHasItsFieldsAndMovesToReady", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Ready."],
      usage,
      toolInput: proposal([gap("Should the email link to the app?", "reversible")]),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Refine chat" });
    await harness.user.click(within(form).getByRole("button", { name: "Refine with Claude" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    expect(screen.getByText(/all would be recorded as assumptions/)).toBeTruthy();
    await harness.user.click(screen.getByRole("button", { name: "Apply to the ticket" }));
    await waitFor(async () =>
      expect(await harness.tracker.getTicket("ai", harness.first.id)).toMatchObject({
        stage: "ready",
        size: "M",
        type: "feature",
      }),
    );
    // Past the backlog there is nothing to refine: the section goes.
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Refine with Claude" })).toBeNull(),
    );
    expect((await harness.tracker.getProject("ai"))!.refineChat).toBeNull();
  });

  it("GivenAnotherTicketsChatUnderWay_ThenThePanelSaysSoAndCanDiscardIt", async () => {
    const model = new InMemoryChatModel({ chunks: ["Hm."], usage, toolInput: proposal([]) });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Refine chat" });
    await harness.user.click(within(form).getByRole("button", { name: "Refine with Claude" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    await harness.router.navigate({ href: `/p/ai/t/${harness.second.key}` });
    const section = await screen.findByRole("region", { name: "Refine with Claude" }, PAGE_LOAD);
    expect(within(section).getByText(/one refine chat at a time/)).toBeTruthy();
    expect(
      within(section).getByRole("link", { name: `${harness.first.key}: Weekly email` }),
    ).toBeTruthy();
    await harness.user.click(within(section).getByRole("button", { name: "Discard that chat" }));
    expect(await screen.findByRole("form", { name: "Refine chat" })).toBeTruthy();
    expect((await harness.tracker.getProject("ai"))!.refineChat).toBeNull();
  });

  it("GivenChatOff_ThenThePanelSaysWhyAndOffersTheRefineTask", async () => {
    const off = await page();
    const section = await screen.findByRole("region", { name: "Refine with Claude" });
    expect(within(section).getByText(/Chat with Claude is off:/)).toBeTruthy();
    expect(
      within(section).getByRole("link", { name: "this project's model settings" }),
    ).toBeTruthy();
    expect(within(section).getByRole("button", { name: "Start refine task instead" })).toBeTruthy();
    expect(off.runs).toBeTruthy();
  });

  it("GivenAFailedTurn_ThenThePanelSaysWhyAndOffersTheRefineTask", async () => {
    const model = new InMemoryChatModel({ chunks: ["Hm."], usage, toolInput: proposal([]) });
    const harness = await page(model);
    model.answer = { status: 529, reason: "overloaded" };
    const form = await screen.findByRole("form", { name: "Refine chat" });
    await harness.user.click(within(form).getByRole("button", { name: "Refine with Claude" }));
    const alert = await within(form).findByRole("alert");
    expect(alert.textContent).toMatch(/Claude couldn't answer: .*overloaded/);
    expect(within(alert).getByRole("button", { name: "Start refine task instead" })).toBeTruthy();
    // No message was stored, so the same button tries again.
    expect(within(form).getByRole("button", { name: "Refine with Claude" })).toBeTruthy();
    expect((await harness.tracker.getProject("ai"))!.refineChat?.chat.messages ?? []).toEqual([]);
  });

  it("GivenASettledProposal_WhenTheNextTurnFails_ThenApplyNoLongerLeads", async () => {
    const model = new InMemoryChatModel({ chunks: ["Settled."], usage, toolInput: proposal([]) });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Refine chat" });
    await harness.user.click(within(form).getByRole("button", { name: "Refine with Claude" }));
    expect(await screen.findByText("Nothing left to ask.")).toBeTruthy();

    // AI-950: the stored proposal may miss what the failed message asked for, so it no longer leads.
    model.answer = { status: 529, reason: "overloaded" };
    await harness.user.type(
      screen.getByRole("textbox", { name: /Ask Claude for changes/ }),
      "Add X",
    );
    await harness.user.click(screen.getByRole("button", { name: "Send to Claude" }));
    await within(form).findByRole("alert");
    expect(screen.queryByText("Nothing left to ask.")).toBeNull();
    expect(screen.getByRole("button", { name: "Send to Claude" }).className).toMatch(
      /\bbg-primary\b/,
    );
  });

  it("GivenAnIdeasTicket_ThenThePanelOffersTheRefineChat", async () => {
    // AI-632: Ideas are refined in chat too (ADR-0187 amended), so auto-refine can't race it.
    await page(new InMemoryChatModel({ chunks: ["Hm."], usage }), false);
    const form = await screen.findByRole("form", { name: "Refine chat" }, PAGE_LOAD);
    expect(within(form).getByRole("button", { name: "Refine with Claude" })).toBeTruthy();
  });

  it("GivenARecommendedAnswer_WhenAndyEditsIt_ThenHisAnswerIsSentAndAClearedOneIsLeftOut", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Two things."],
      usage,
      toolInput: proposal([gap("Which day?", "direction"), gap("Which hour?", "direction")]),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Refine chat" });
    await harness.user.click(within(form).getByRole("button", { name: "Refine with Claude" }));
    const day = await screen.findByLabelText("1. Which day?");
    await harness.user.clear(day);
    await harness.user.type(day, "Sunday");
    await harness.user.clear(screen.getByLabelText("2. Which hour?"));
    model.answer = { chunks: ["Settled."], usage, toolInput: proposal([], "S") };
    await harness.user.click(screen.getByRole("button", { name: "Send answers" }));
    await waitFor(() => expect(model.calls).toHaveLength(2));
    const sent = model.calls[1]!.messages[2]!.content;
    expect(sent).toContain("Andy:\n1. Which day?\nAnswer: Sunday");
    expect(sent).not.toContain("Which hour?\nAnswer");
  });
});
