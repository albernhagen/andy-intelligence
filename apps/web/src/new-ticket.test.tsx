import { afterEach, describe, expect, it } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { InMemoryChatModel } from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { startOptions } from "@/components/NewTicketSteps";
import { Toaster, resetToasts } from "@/components/ui/toast";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";

/**
 * AI-632: the New ticket wizard from any screen, over the real API in-process: Describe (same
 * call as MCP create_ticket), Refine (the refine chat on the Ideas ticket), Start. AI-916: one
 * description first, drafted by Claude (MCP sort_new_work). Tickets only since AI-1005: epics come
 * from Plan this change.
 */

const REPO = "albernhagen/andy-intelligence";
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const proposal = {
  summary: "A filter box on the board.",
  type: "feature",
  size: "S",
  sizeReason: "One input on one screen.",
  risk: "low",
  riskReason: "UI only.",
  confidence: "high",
  confidenceReason: "Clear ask.",
  productImpact: "low",
  productImpactReason: "no user notices it",
  architectureImpact: "low",
  architectureImpactReason: "inside one component",
  outOfScope: ["Saved filters"],
  touches: ["apps/web/src/pages/BoardPage.tsx"],
  body: "Andy can't find a card on a long board. Add a filter box.",
  acceptanceCriteria: ["WHEN Andy types in the filter the system shall show matching cards"],
  gaps: [],
};

// Radix RadioGroup (Start's options) measures itself.
stubResizeObserver();
afterEach(() => act(() => resetToasts()));

async function board(opts: Parameters<typeof renderApp>[1] = {}) {
  const harness = renderApp("/p/ai", { githubConnected: true, ...opts });
  render(<Toaster />);
  await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  harness.codeHost.files.set(BRIEF_PATH, "# Project brief");
  const epic = await harness.service.create(
    "ai",
    { type: "epic", title: "UX overhaul", outcome: "Calls to action are easy to see" },
    "andy",
  );
  await harness.router.invalidate();
  await screen.findByRole("heading", { name: /Board/ }, PAGE_LOAD);
  return { harness, epic };
}

/** New, describe, Continue: with no chat here the sort falls back to a ticket titled by it. */
async function describeTicket(harness: ReturnType<typeof renderApp>, title: string) {
  await harness.user.click(screen.getByRole("button", { name: /^New\b/ }));
  const describe = await screen.findByRole("form", { name: "Describe the work" });
  await harness.user.type(within(describe).getByLabelText("What do you want done?"), title);
  await harness.user.click(within(describe).getByRole("button", { name: "Continue" }));
  const form = await screen.findByRole("form", { name: "New ticket" });
  expect(within(form).getByLabelText<HTMLInputElement>("Title").value).toBe(title);
  return form;
}

const created = async (harness: ReturnType<typeof renderApp>) =>
  (await harness.tracker.listTickets("ai")).find((t) => t.key === "AI-2");

describe("New ticket wizard", () => {
  it("GivenATitleAndEpic_WhenAndySavesToIdeas_ThenItLandsInIdeasUnderItAndAToastNamesIt", async () => {
    const { harness, epic } = await board();
    const form = await describeTicket(harness, "Add a quick filter");
    await harness.user.selectOptions(
      await within(form).findByLabelText("Epic (optional)"),
      epic.id,
    );

    await harness.user.click(within(form).getByRole("button", { name: "Save to Ideas" }));

    expect(await screen.findByText(/^Created AI-2: Add a quick filter$/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open" })).toBeTruthy();
    expect(screen.queryByRole("form", { name: "New ticket" })).toBeNull();
    expect(await created(harness)).toMatchObject({
      parentId: epic.id,
      stage: "backlog",
      upNextRank: null,
    });
  });

  it("GivenUrgentSwitchedOn_WhenAndySavesToIdeas_ThenTheTicketIsUrgentAndItsHistorySaysWho", async () => {
    // AI-1150: the New ticket dialog sets the urgent mark as the ticket is made.
    const { harness } = await board();
    const form = await describeTicket(harness, "Hotfix the login");
    await harness.user.click(within(form).getByRole("switch", { name: /Urgent/ }));

    await harness.user.click(within(form).getByRole("button", { name: "Save to Ideas" }));

    await screen.findByText(/^Created AI-2: Hotfix the login$/);
    const ticket = await created(harness);
    expect(ticket?.urgent).toBe(true);
    const events = await harness.tracker.listEvents("ai", ticket!.id);
    expect(events.find((e) => e.kind === "fields_changed")).toMatchObject({
      actor: expect.stringMatching(/^(andy|user:)/),
      data: { diff: { urgent: { from: false, to: true } } },
    });
  });

  it("GivenChatOn_WhenAndyRefinesWithClaudeAndApplies_ThenStartOffersKeepReadyAndFinishCloses", async () => {
    const model = new InMemoryChatModel({ chunks: ["Clear."], usage, toolInput: proposal });
    const { harness } = await board({ chatModel: model });
    const form = await describeTicket(harness, "Add a quick filter");
    await harness.user.click(within(form).getByRole("button", { name: "Next: refine" }));

    const chat = await screen.findByRole("form", { name: "Refine chat" }, PAGE_LOAD);
    await harness.user.click(within(chat).getByRole("button", { name: "Refine with Claude" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    await harness.user.click(screen.getByRole("button", { name: "Apply to the ticket" }));
    expect(await screen.findByText(/AI-2 meets its Ready checklist and is Ready/)).toBeTruthy();

    await harness.user.click(screen.getByRole("button", { name: "Next: start" }));
    const keep = await screen.findByRole("radio", { name: /Keep Ready/ });
    expect(keep.getAttribute("aria-checked")).toBe("true");
    // Builds are off for a new project: Start build now says so and can't be picked.
    expect(screen.getByRole("radio", { name: /Start build now/ }).hasAttribute("disabled")).toBe(
      true,
    );
    await harness.user.click(screen.getByRole("button", { name: "Finish" }));

    expect(await screen.findByText(/^Created AI-2: Add a quick filter$/)).toBeTruthy();
    expect(await created(harness)).toMatchObject({ stage: "ready", size: "S", type: "feature" });
  });

  it("GivenRefineSkipped_WhenAndyFinishes_ThenTheDefaultSendsItToUpNextForAutoRefine", async () => {
    const { harness } = await board();
    const form = await describeTicket(harness, "Fix flaky check");
    await harness.user.click(within(form).getByRole("button", { name: "Next: refine" }));
    await harness.user.click(await screen.findByRole("button", { name: "Skip to start" }));

    const upNext = await screen.findByRole("radio", { name: /Up next/ });
    expect(upNext.getAttribute("aria-checked")).toBe("true");
    expect(upNext.textContent).toMatch(/Auto-refine readies it/);
    await harness.user.click(screen.getByRole("button", { name: "Finish" }));

    await screen.findByText(/^Created AI-2: Fix flaky check$/);
    expect(screen.getByText("In Up next.")).toBeTruthy();
    expect((await created(harness))?.upNextRank).not.toBeNull();
  });

  it("GivenAnyScreen_WhenAndyPressesC_ThenNewOpensOnOneDescriptionBoxFocused", async () => {
    const { harness } = await board();

    await harness.user.keyboard("c");

    const form = await screen.findByRole("form", { name: "Describe the work" });
    expect(screen.getByRole("heading", { name: "New" })).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(within(form).getByLabelText("What do you want done?")),
    );
  });

  it("GivenTheSortCallFailsOnTheNetwork_WhenAndyContinues_ThenItGoesOnAsATicketWithHisText", async () => {
    const { harness } = await board({
      beforeFetch: async (request) => {
        if (request.url.endsWith("/new/sort")) throw new Error("offline");
      },
    });
    await describeTicket(harness, "Keep my words");

    expect(screen.getByLabelText("About this draft").textContent).toMatch(/couldn't draft it/);
  });

  it("GivenTheSortIsRefused_WhenAndyContinues_ThenStep1StaysWithTheError", async () => {
    const { harness } = await board();
    await harness.user.keyboard("c");
    const describe = await screen.findByRole("form", { name: "Describe the work" });
    await harness.user.click(within(describe).getByLabelText("What do you want done?"));
    await harness.user.paste("x".repeat(8_001));

    await harness.user.click(within(describe).getByRole("button", { name: "Continue" }));

    expect(await within(describe).findByRole("alert")).toBeTruthy();
    expect(screen.queryByRole("form", { name: "New ticket" })).toBeNull();
  });

  it("GivenChatIsOff_WhenAndyContinues_ThenItStartsFromHisTextAndSaysWhy", async () => {
    const { harness } = await board();
    await describeTicket(harness, "Fix the export button");

    expect(screen.getByLabelText("About this draft").textContent).toMatch(
      /^Started from your text: /,
    );
    expect(screen.getByRole("heading", { name: "New ticket" })).toBeTruthy();
  });

  it("GivenTheCreateFails_WhenAndySubmits_ThenTheWizardStaysWithTheErrorAndHisText", async () => {
    let fail = false;
    const { harness } = await board({
      beforeFetch: async (request) => {
        if (fail && request.method === "POST" && request.url.endsWith("/tickets"))
          throw new Error("offline");
      },
    });
    const form = await describeTicket(harness, "Keep me");
    fail = true;

    await harness.user.click(within(form).getByRole("button", { name: "Save to Ideas" }));

    expect(await within(form).findByRole("alert")).toBeTruthy();
    expect(within(form).getByLabelText<HTMLInputElement>("Title").value).toBe("Keep me");
    expect((await harness.tracker.listTickets("ai")).some((t) => t.title === "Keep me")).toBe(
      false,
    );
  });
});

describe("New makes tickets only (AI-1005)", () => {
  it("GivenTheDescribeStep_ThenItOffersNoKindSwitchAndEDoesNothing", async () => {
    const { harness } = await board();
    await describeTicket(harness, "Plan from the web");
    expect(screen.queryByRole("button", { name: "Epic" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Kind" })).toBeNull();

    await harness.user.keyboard("{Escape}");
    await harness.user.keyboard("e");

    expect(screen.queryByRole("form", { name: "New epic" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "New epic" })).toBeNull();
  });

  it("GivenClaudeDraftsATicket_WhenAndyContinues_ThenTheTicketFormIsPrefilled", async () => {
    const model = new InMemoryChatModel({
      chunks: [],
      usage,
      toolInput: { title: "Export runs as CSV", body: "Add a CSV export to the runs list." },
    });
    const { harness } = await board({ chatModel: model });
    await harness.user.keyboard("c");
    const describe = await screen.findByRole("form", { name: "Describe the work" });
    await harness.user.type(
      within(describe).getByLabelText("What do you want done?"),
      "let me export runs as csv",
    );
    await harness.user.click(within(describe).getByRole("button", { name: "Continue" }));

    const form = await screen.findByRole("form", { name: "New ticket" }, PAGE_LOAD);
    expect(within(form).getByLabelText<HTMLInputElement>("Title").value).toBe("Export runs as CSV");
    expect(screen.getByLabelText("About this draft").textContent).toBe(
      "Claude drafted this ticket from your description.",
    );
    expect(await harness.tracker.listTickets("ai")).toHaveLength(1);
  });
});

describe("startOptions", () => {
  const project = { autoRefine: true, autoBuild: true, buildEnabled: true, mergeMode: null };

  it("GivenAReadyTicketWithAutoBuild_ThenKeepReadySaysAutoBuildStartsIt", () => {
    const { options, initial } = startOptions({ stage: "ready" }, project);
    expect(initial).toBe("ready");
    expect(options[0]!.description).toBe(
      "Then auto-build starts it in order, and you merge its PR.",
    );
    // Auto-build may already be starting it: no second start to race it.
    expect(options.map((o) => o.value)).toEqual(["ready"]);
  });

  it("GivenAReadyTicketWithAutoBuildOffAndBuildsOn_ThenStartBuildNowCanBePicked", () => {
    const { options } = startOptions({ stage: "ready" }, { ...project, autoBuild: false });
    expect(options.map((o) => o.value)).toEqual(["ready", "build"]);
    expect(options[1]!.disabled).toBe(false);
  });

  it("GivenAutoRefineOff_ThenUpNextSaysAndyRefinesIt", () => {
    const { options, initial } = startOptions(
      { stage: "backlog" },
      { ...project, autoRefine: false, mergeMode: "all-clean" },
    );
    expect(initial).toBe("up-next");
    expect(options[0]!.description).toMatch(/You refine it on its page/);
  });
});
