import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_ROUTING, InMemoryChatModel } from "@andy/contracts";
import { BRIEF_PATH, DEFAULT_ROUTE } from "@andy/domain";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-299: ideate from the board, over the real API in-process (AI-134's ideate agent task). */

const REPO = "albernhagen/andy-intelligence";

async function board(chatModel?: InMemoryChatModel) {
  const harness = renderApp("/p/ai", { githubConnected: true, chatModel });
  await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  if (chatModel) {
    // Chat on: the Claude API provider enabled, and a brief on the default branch to read.
    await harness.routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: true },
        },
      },
      null,
    );
    harness.codeHost.files.set(BRIEF_PATH, "# Project brief");
  }
  await harness.router.invalidate();
  await screen.findByRole("heading", { name: /Board/ }, PAGE_LOAD);
  return harness;
}

async function startIdeate(harness: Awaited<ReturnType<typeof board>>, idea: string) {
  await harness.user.click(screen.getByRole("button", { name: "Shape an idea" }));
  const form = await screen.findByRole("form", { name: "Shape an idea" });
  await harness.user.type(within(form).getByLabelText("Idea"), idea);
  await harness.user.click(within(form).getByRole("button", { name: "Shape the idea" }));
}

describe("ideate from the board", () => {
  it("GivenAnIdea_WhenAndyStartsIdeate_ThenAnIdeateAgentTaskStartsWithIt", async () => {
    const harness = await board();
    await startIdeate(harness, "A weekly summary email");

    const task = await screen.findByRole("region", { name: "Shape an idea agent task" });
    expect(within(task).getByText("queued")).toBeTruthy();
    const [run] = await harness.runs.listActive("ai");
    expect(run).toMatchObject({ step: "ideate", ticketId: null, idea: "A weekly summary email" });
    expect(
      within(task).getByRole("link", { name: "Agent task · shape an idea" }).getAttribute("href"),
    ).toBe(`/p/ai/runs/${run!.id}`);
  });

  it("GivenAStartedIdeate_WhenItRecordsAnEpic_ThenItsSummaryShowsAndTheEpicIsInIdeas", async () => {
    const harness = await board();
    await startIdeate(harness, "A weekly summary email");
    await screen.findByRole("region", { name: "Shape an idea agent task" });
    const [run] = await harness.runs.listActive("ai");
    const epic = await harness.service.create(
      "ai",
      { type: "epic", title: "Weekly summary email" },
      "andy",
    );
    await harness.runs.update(
      run!.id,
      { status: "succeeded", summary: `Created epic ${epic.key} in Ideas.` },
      ["queued"],
    );
    await harness.queryClient.invalidateQueries();

    const task = screen.getByRole("region", { name: "Shape an idea agent task" });
    // The summary renders as markdown, so its ticket key is a link inside the paragraph (AI-543).
    expect(
      await within(task).findByText(
        (_, el) => el?.textContent === `Created epic ${epic.key} in Ideas.` && el.tagName === "P",
      ),
    ).toBeTruthy();
    expect(within(task).getByText("succeeded")).toBeTruthy();
    // An epic gets no card (AI-403): with no tickets yet, the Epic filter and the roadmap list it.
    await harness.user.click(screen.getByRole("combobox", { name: "Epic" }));
    expect(
      await screen.findByRole("option", { name: `${epic.key}: Weekly summary email` }),
    ).toBeTruthy();
    expect(document.querySelector(`[data-ticket="${epic.key}"]`)).toBeNull();
  });

  it("GivenARejectedResult_WhenTheTaskEnds_ThenTheReasonShowsAsTheTaskRecordedIt", async () => {
    const harness = await board();
    await startIdeate(harness, "Another idea");
    await screen.findByRole("region", { name: "Shape an idea agent task" });
    const [run] = await harness.runs.listActive("ai");
    const reason = "Its result wasn't recorded: the hourly cap on ideas is reached.";
    await harness.runs.update(run!.id, { status: "failed", error: reason }, ["queued"]);
    await harness.queryClient.invalidateQueries();

    const task = screen.getByRole("region", { name: "Shape an idea agent task" });
    expect(await within(task).findByText(reason)).toBeTruthy();
  });

  it("GivenAnIdeateTaskInFlight_WhenAndyStartsAnother_ThenTheApisReasonShowsAndNothingStarts", async () => {
    const harness = await board();
    await harness.runs.create({
      projectId: "ai",
      ticketId: null,
      step: "ideate",
      route: DEFAULT_ROUTE,
      tier: "strong",
      deadline: null,
      prompt: "ideate",
      maxTurns: 40,
      idea: "First idea",
    });
    await startIdeate(harness, "Second idea");

    const form = screen.getByRole("form", { name: "Shape an idea" });
    expect(await within(form).findByText(/already has a ideate task in flight/)).toBeTruthy();
    expect(await harness.runs.listActive("ai")).toHaveLength(1);
  });

  it("GivenTheForm_WhenAndyCancels_ThenItCloses", async () => {
    const harness = await board();
    await harness.user.click(screen.getByRole("button", { name: "Shape an idea" }));
    const form = await screen.findByRole("form", { name: "Shape an idea" });
    expect(
      within(form).getByRole("button", { name: "Shape the idea" }).hasAttribute("disabled"),
    ).toBe(true);
    await harness.user.click(within(form).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("form", { name: "Shape an idea" })).toBeNull());
  });
});

/** AI-433: the same form with chat on: Andy shapes the idea with Claude and records it himself. */
describe("ideate with Claude", () => {
  const usage = {
    inputTokens: 1_000,
    outputTokens: 200,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    fetches: 0,
  };
  const proposal = (title: string) => ({
    summary: "Weekly totals by email.",
    epic: {
      title,
      outcome: "Andy gets Monday's totals without opening the app.",
      body: "Runners forget to look.",
      acceptanceCriteria: ["WHEN it is Monday the system shall email last week's totals"],
      slices: [{ title: "Totals query", summary: "Sum the week." }],
    },
    spec: { path: "specs/weekly-summary.md", markdown: "## Problem" },
  });

  async function open(harness: Awaited<ReturnType<typeof board>>) {
    await harness.user.click(screen.getByRole("button", { name: "Shape an idea" }));
    return screen.findByRole("form", { name: "Shape an idea with Claude" });
  }

  it("GivenChatOn_WhenAndySendsAnIdeaAsksForAChangeAndRecords_ThenTheEpicIsCreatedOnlyThen", async () => {
    const model = new InMemoryChatModel({
      chunks: ["An epic for a weekly email."],
      usage,
      toolInput: proposal("Weekly email"),
    });
    const harness = await board(model);
    const form = await open(harness);
    expect(within(form).queryByRole("button", { name: "Record epic" })).toBeNull();
    await harness.user.type(within(form).getByLabelText("Idea"), "A weekly summary email");
    await harness.user.click(within(form).getByRole("button", { name: "Send to Claude" }));

    const proposed = await screen.findByRole("region", { name: "Proposed epic" });
    expect(within(proposed).getByRole("heading", { name: "Weekly email" })).toBeTruthy();
    expect(within(proposed).getByText("Spec draft: specs/weekly-summary.md")).toBeTruthy();
    expect(screen.getByText("An epic for a weekly email.")).toBeTruthy();
    expect(await harness.tracker.listTickets("ai")).toEqual([]);

    model.answer = { chunks: ["Renamed."], usage, toolInput: proposal("Weekly digest") };
    const more = screen.getByLabelText("Ask Claude for changes") as HTMLTextAreaElement;
    expect(more.value).toBe("");
    await harness.user.type(more, "Call it a digest");
    await harness.user.click(screen.getByRole("button", { name: "Send to Claude" }));
    expect(await screen.findByRole("heading", { name: "Weekly digest" })).toBeTruthy();

    await harness.user.click(screen.getByRole("button", { name: "Record epic" }));
    const done = await screen.findByRole("region", { name: "Shape an idea with Claude" });
    expect(await within(done).findByRole("link", { name: "AI-1" })).toBeTruthy();
    expect(done.textContent).toMatch(/Recorded: AI-1 is in Ideas/);
    expect(within(done).getByRole("link", { name: /Spec draft PR #/ })).toBeTruthy();
    const [epic] = await harness.tracker.listTickets("ai");
    expect(epic).toMatchObject({ type: "epic", title: "Weekly digest" });
    expect((await harness.tracker.getProject("ai"))!.ideateChat).toBeNull();
  });

  it("GivenAFailedTurn_ThenTheReasonShows_TheMessageStays_AndTheAgentTaskIsOffered", async () => {
    const harness = await board(new InMemoryChatModel({ status: 529 }));
    const form = await open(harness);
    await harness.user.type(within(form).getByLabelText("Idea"), "A weekly summary email");
    await harness.user.click(within(form).getByRole("button", { name: "Send to Claude" }));
    expect(await screen.findByText(/Claude couldn.t answer: .*529/)).toBeTruthy();
    expect((screen.getByLabelText("Idea") as HTMLTextAreaElement).value).toBe(
      "A weekly summary email",
    );
    await harness.user.click(screen.getByRole("button", { name: "Use an agent task instead" }));
    const agent = await screen.findByRole("form", { name: "Shape an idea" });
    expect(within(agent).getByRole("button", { name: "Shape the idea" })).toBeTruthy();
    await harness.user.click(
      within(agent).getByRole("button", { name: "Chat with Claude instead" }),
    );
    expect(await screen.findByRole("form", { name: "Shape an idea with Claude" })).toBeTruthy();
  });

  it("GivenAConversation_WhenAndyStartsOver_ThenItAndTheProposalAreGone", async () => {
    const model = new InMemoryChatModel({
      chunks: ["An epic."],
      usage,
      toolInput: proposal("Weekly email"),
    });
    const harness = await board(model);
    const form = await open(harness);
    await harness.user.type(within(form).getByLabelText("Idea"), "A weekly summary email");
    await harness.user.click(within(form).getByRole("button", { name: "Send to Claude" }));
    await screen.findByRole("region", { name: "Proposed epic" });
    await harness.user.click(screen.getByRole("button", { name: "Start over" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Proposed epic" })).toBeNull());
    expect(screen.getByLabelText("Idea")).toBeTruthy();
    expect(await harness.tracker.listTickets("ai")).toEqual([]);
  });

  it("GivenChatOff_WhenAndyOpensIdeate_ThenTheAgentFormSaysWhyAndLinksRoutingSettings", async () => {
    const harness = await board();
    await harness.user.click(screen.getByRole("button", { name: "Shape an idea" }));
    const form = await screen.findByRole("form", { name: "Shape an idea" });
    expect(within(form).getByText(/Chat with Claude is off: /)).toBeTruthy();
    expect(
      within(form)
        .getByRole("link", { name: "this project's model settings" })
        .getAttribute("href"),
    ).toBe("/p/ai/settings#models");
    expect(within(form).queryByRole("button", { name: "Chat with Claude instead" })).toBeNull();
  });
});
