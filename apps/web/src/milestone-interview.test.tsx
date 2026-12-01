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
  if (path.endsWith("/roadmap")) await screen.findByText("M1: Summaries", {}, PAGE_LOAD);
  else await screen.findByRole("heading", { name: /^M\d: / }, PAGE_LOAD);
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

  it("GivenAProposalWithEpics_WhenAndyAccepts_ThenTheyAreCreatedOnTheMilestone_AndTheInterviewGoes", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Ready."],
      usage,
      toolInput: proposal("Weekly email", []),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    expect(within(form).queryByRole("button", { name: /^Accept/ })).toBeNull();
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    expect(screen.getByText(/Accept creates 1 epic on this milestone and 1 story/)).toBeTruthy();
    await harness.user.click(
      screen.getByRole("button", { name: "Accept: create 1 epic and 1 story" }),
    );

    expect(await screen.findByText(/Created 1 epic and 1 story: AI-1\./)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Proposal so far" })).toBeNull();
    const tickets = await harness.tracker.listTickets("ai");
    expect(tickets.map((t) => t.title).sort()).toEqual(["Totals query", "Weekly email"]);
    expect(tickets.find((t) => t.type === "epic")!.milestoneId).toBe("m1");
    expect((await harness.tracker.getProject("ai"))!.milestoneInterview).toBeNull();
    // The page shows the new epic and the milestone's spec.
    const epics = await screen.findByRole("heading", { name: "Spec" });
    expect(epics).toBeTruthy();
    expect(await screen.findAllByText(/Weekly email/)).not.toHaveLength(0);
    expect(model.calls).toHaveLength(1);
  });

  it("GivenAnAcceptStoppedPartWay_ThenThePanelSaysHowFar_AndAcceptAgainFinishes", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Ready."],
      usage,
      toolInput: proposal("Weekly email", []),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    const project = (await harness.tracker.getProject("ai"))!;
    await harness.tracker.updateProject("ai", {
      milestoneInterview: {
        ...project.milestoneInterview!,
        accept: { by: "user:andy", startedAt: AT, leaseUntil: null, ticketIds: [] },
      },
    });
    await harness.router.navigate({ href: "/p/ai/m/m2" });
    await screen.findByRole("heading", { name: "M2: Sharing" }, PAGE_LOAD);
    await harness.router.navigate({ href: "/p/ai/m/m1" });
    expect(
      await screen.findByText(/Accepting stopped part way: 0 of 2 tickets were created/),
    ).toBeTruthy();
    expect(screen.queryByRole("form", { name: "Interview with Claude" })).toBeNull();
    await harness.user.click(screen.getByRole("button", { name: "Accept again" }));
    await waitFor(async () => expect(await harness.tracker.listTickets("ai")).toHaveLength(2));
    await screen.findByRole("form", { name: "Interview with Claude" });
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

  it("GivenAnApprovedMilestoneWithNoEpics_ThenTheRoadmapAndItsPageLeadIntoTheInterview", async () => {
    const model = new InMemoryChatModel({ chunks: ["Hi."], usage, toolInput: proposal("E", []) });
    const harness = await page(model, "/p/ai/roadmap");
    const row = () => document.querySelector('[data-milestone="m1"]') as HTMLElement;
    const lead = await within(row()).findByRole("link", { name: "Interview with Claude" });
    expect(lead.getAttribute("href")).toBe("/p/ai/m/m1#milestone-interview");
    expect(row().textContent).toContain("Next step: No epics yet.");
    // Not reviewed: no step.
    const later = document.querySelector('[data-milestone="m3"]') as HTMLElement;
    expect(within(later).queryByText(/Next step/)).toBeNull();

    await harness.user.click(lead);
    const form = await screen.findByRole("form", { name: "Interview with Claude" }, PAGE_LOAD);
    expect(screen.getAllByText(/Next step:/)).toHaveLength(1);
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    // Under way with a proposal: the step reopens it; the other milestone waits for this one.
    expect(
      await screen.findByText(/A proposal from your interview waits for your accept\./),
    ).toBeTruthy();
    await harness.router.navigate({ href: "/p/ai/roadmap" });
    const reopen = await within(row()).findByRole("link", { name: "Reopen the interview" });
    expect(reopen.getAttribute("href")).toBe("/p/ai/m/m1#milestone-interview");
    const other = document.querySelector('[data-milestone="m2"]') as HTMLElement;
    expect(other.textContent).toContain("can start once the one for M1: Summaries");
  });

  it("GivenChatOff_ThenTheNextStepSaysWhy_LinksToRouting_AndOffersBreakdown", async () => {
    await page(undefined, "/p/ai/roadmap");
    const row = document.querySelector('[data-milestone="m1"]') as HTMLElement;
    expect(await within(row).findByText(/Chat with Claude is off:/)).toBeTruthy();
    expect(within(row).getByRole("link", { name: "Model routing" }).getAttribute("href")).toBe(
      "/p/ai/settings#routing",
    );
    expect(within(row).getByRole("link", { name: "add an epic" }).getAttribute("href")).toBe(
      "/p/ai/m/m1",
    );
    expect(row.textContent).toContain("use Breakdown to draft its tickets");
  });

  it("GivenAnswersAndANote_ThenTheMessageHoldsOnlyAnsweredQuestionsNumberedThenTheNote", () => {
    expect(interviewMessage(["A?", "B?"], ["", " yes "], " and more ")).toBe(
      "2. B?\nAnswer: yes\n\nand more",
    );
    expect(interviewMessage(["A?"], [], "")).toBe("");
  });
});
