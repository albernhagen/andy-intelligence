import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_ROUTING, InMemoryChatModel } from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { interviewMessage } from "@/components/MilestoneInterview";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-434: a milestone's interview with Claude on its page, over the real API in-process. */

const AT = "2026-12-01T00:00:00.000Z";
const REPO = "albernhagen/andy-intelligence";
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const proposal = (title: string, questions: string[]) => ({
  summary: "One epic so far.",
  spec: "## Goal\n\nWeekly totals.",
  questions,
  epics: [
    {
      title,
      outcome: "Andy gets Monday's totals without opening the app.",
      body: "Runners forget to look.",
      acceptanceCriteria: ["WHEN it is Monday the system shall email last week's totals"],
      stories: [
        {
          title: "Totals query",
          type: "feature",
          size: "S",
          sizeReason: "One query.",
          body: "Sum the week.",
          acceptanceCriteria: ["WHEN a week ends the system shall store its totals"],
          touches: [],
          blockedBy: [],
        },
      ],
    },
  ],
});

async function page(chatModel?: InMemoryChatModel, path = "/p/ai/m/m1") {
  const harness = renderApp("/", { githubConnected: true, chatModel });
  await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI", repos: [REPO] });
  const milestone = (id: string, name: string, status: "approved" | "not_reviewed") =>
    harness.milestones.create({
      id,
      projectId: "ai",
      name,
      outcome: `${name} works`,
      order: 1,
      status,
      createdAt: AT,
      updatedAt: AT,
    });
  await milestone("m1", "M1: Summaries", "approved");
  await milestone("m2", "M2: Sharing", "approved");
  await milestone("m3", "M3: Later", "not_reviewed");
  if (chatModel) {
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
  await harness.router.navigate({ href: path });
  await screen.findByRole("heading", { name: /^M\d: / }, PAGE_LOAD);
  return harness;
}

describe("milestone interview", () => {
  it("GivenChatOn_WhenAndyStartsAndAnswersInPlace_ThenTheProposalUpdatesAndNothingIsCreated", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Two things to settle."],
      usage,
      toolInput: proposal("Weekly email", ["Which day? (default: Monday)", "Who gets it?"]),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));

    const proposed = await screen.findByRole("region", { name: "Proposal so far" });
    expect(within(proposed).getByText(/1 epic, 1 story/)).toBeTruthy();
    expect(within(proposed).getByRole("heading", { name: "1. Weekly email" })).toBeTruthy();
    expect(within(proposed).getByText("Totals query")).toBeTruthy();
    expect(screen.getByText("Two things to settle.")).toBeTruthy();
    expect(model.calls[0]!.messages[0]!.content.endsWith("Andy:\nStart the interview.")).toBe(true);

    // Each question has its own answer box; only answered ones are sent, with their question.
    model.answer = { chunks: ["Settled."], usage, toolInput: proposal("Weekly digest", []) };
    await harness.user.type(screen.getByLabelText("2. Who gets it?"), "Only me");
    await harness.user.type(
      screen.getByLabelText("Anything else, or what to change (optional)"),
      "Call it a digest",
    );
    await harness.user.click(screen.getByRole("button", { name: "Send answers" }));
    expect(await screen.findByRole("heading", { name: "1. Weekly digest" })).toBeTruthy();
    expect(model.calls[1]!.messages[2]!.content).toContain(
      "Andy:\n2. Who gets it?\nAnswer: Only me\n\nCall it a digest",
    );
    await waitFor(() => expect(screen.queryByText("Claude's questions")).toBeNull());
    expect((screen.getByLabelText("Ask Claude for changes") as HTMLTextAreaElement).value).toBe("");
    expect(await harness.tracker.listTickets("ai")).toEqual([]);

    await harness.user.click(screen.getByRole("button", { name: "Start over" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Proposal so far" })).toBeNull(),
    );
    expect((await harness.tracker.getProject("ai"))!.milestoneInterview).toBeNull();
  });

  it("GivenAFailedTurn_ThenTheReasonShowsAndWhatAndyTypedStays", async () => {
    const harness = await page(new InMemoryChatModel({ status: 529 }));
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    const notes = within(form).getByLabelText("Anything Claude should know first (optional)");
    await harness.user.type(notes, "Keep it small");
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    expect(await screen.findByText(/Claude couldn.t answer: .*529/)).toBeTruthy();
    expect((notes as HTMLTextAreaElement).value).toBe("Keep it small");
  });

  it("GivenAnInterviewOnAnotherMilestone_ThenThisOneSaysSoAndLinksThere", async () => {
    const model = new InMemoryChatModel({ chunks: ["Hi."], usage, toolInput: proposal("E", []) });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    await harness.router.navigate({ href: "/p/ai/m/m2" });
    await screen.findByRole("heading", { name: "M2: Sharing" }, PAGE_LOAD);
    expect(await screen.findByText(/is under way/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "M1: Summaries" }).getAttribute("href")).toBe(
      "/p/ai/m/m1",
    );
    expect(screen.queryByRole("form", { name: "Interview with Claude" })).toBeNull();
  });

  it("GivenChatOff_ThenTheSectionSaysWhyAndLinksToModelRouting", async () => {
    await page();
    expect(await screen.findByText(/Chat with Claude is off for this project/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Model routing" }).getAttribute("href")).toBe(
      "/p/ai/settings#routing",
    );
    expect(screen.queryByRole("form", { name: "Interview with Claude" })).toBeNull();
  });

  it("GivenAMilestoneNotApproved_ThenThereIsNoInterview", async () => {
    await page(undefined, "/p/ai/m/m3");
    expect(screen.queryByRole("heading", { name: "Interview with Claude" })).toBeNull();
  });

  it("GivenAnswersAndANote_ThenTheMessageHoldsOnlyAnsweredQuestionsNumberedThenTheNote", () => {
    expect(interviewMessage(["A?", "B?"], ["", " yes "], " and more ")).toBe(
      "2. B?\nAnswer: yes\n\nand more",
    );
    expect(interviewMessage(["A?"], [], "")).toBe("");
  });
});
