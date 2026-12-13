import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { DEFAULT_ROUTING, InMemoryChatModel, InMemoryWatchdogQueue } from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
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
const question = (q: string, required: boolean) => ({
  question: q,
  required,
  context: "The email goes out once a week.",
  options: [
    { label: "Monday", consequence: "Start of the week." },
    { label: "Friday", consequence: "End of the week." },
  ],
  recommendation: { answer: "Monday", reason: "Plans the week." },
});
const proposal = (title: string, questions: unknown[]) => ({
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

async function page(
  chatModel?: InMemoryChatModel,
  path = "/p/ai/m/m1",
  watchdogQueue?: InMemoryWatchdogQueue,
) {
  const harness = renderApp("/", { githubConnected: true, chatModel, watchdogQueue });
  const created = await harness.tracker.createProject({
    name: "Andy Intelligence",
    key: "AI",
    repos: [REPO],
  });
  // Off: these tests drive the interview by hand; auto-plan would draft other milestones (AI-546).
  await harness.tracker.updateProject(created.id, { autoPlan: false });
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
  if (path.endsWith("/board/plan")) await screen.findByText("M1: Summaries", {}, PAGE_LOAD);
  else await screen.findByRole("heading", { name: /^M\d: / }, PAGE_LOAD);
  return harness;
}

describe("milestone interview", () => {
  it("GivenChatOn_WhenAndyStartsAndAnswersInPlace_ThenTheProposalUpdatesAndNothingIsCreated", async () => {
    const model = new InMemoryChatModel({
      chunks: ["Two things to settle."],
      usage,
      toolInput: proposal("Weekly email", [
        question("Which day?", true),
        question("Who gets it?", false),
      ]),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));

    const proposed = await screen.findByRole("region", { name: "Proposal so far" });
    expect(within(proposed).getByText(/1 epic, 1 ticket/)).toBeTruthy();
    expect(within(proposed).getByRole("heading", { name: "1. Weekly email" })).toBeTruthy();
    expect(within(proposed).getByText("Totals query")).toBeTruthy();
    expect(screen.getByText("Two things to settle.")).toBeTruthy();
    expect(model.calls[0]!.messages[0]!.content.endsWith("Andy:\nStart the interview.")).toBe(true);

    // AI-485: each question says Required or Optional, its options and Claude's pick.
    const asked = screen.getByRole("region", { name: "Claude's questions" });
    const day = within(asked).getByRole("listitem", { name: "1. Which day?" });
    expect(within(day).getByText("Required")).toBeTruthy();
    expect(within(day).getByRole("button", { name: /Monday \(Claude's pick\)/ })).toBeTruthy();
    expect(within(asked).getByText(/1 required question waits for you/)).toBeTruthy();

    // An optional answer is stored at once, with no turn.
    await harness.user.type(screen.getByLabelText("Your own answer to question 2"), "Only me");
    await harness.user.click(
      within(within(asked).getByRole("listitem", { name: "2. Who gets it?" })).getByRole("button", {
        name: "Save my answer",
      }),
    );
    expect(
      await screen.findByText(
        (_, el) => el?.tagName === "P" && el.textContent === "Answered: Only me",
      ),
    ).toBeTruthy();
    expect(model.calls).toHaveLength(1);
    // AI-863: one next move, and Accept says it leaves the answer out until a redraft.
    expect(screen.getByText(/^Next: answer the required question above/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Accept without my answers/ })).toBeTruthy();

    // The last required answer redrafts with every answer.
    model.answer = { chunks: ["Settled."], usage, toolInput: proposal("Weekly digest", []) };
    await harness.user.click(within(day).getByRole("button", { name: /^Friday/ }));
    expect(await screen.findByRole("heading", { name: "1. Weekly digest" })).toBeTruthy();
    const sent = model.calls[1]!.messages[2]!.content;
    expect(sent).toContain("1. Which day?\nAnswer: Friday");
    expect(sent).toContain("2. Who gets it?\nAnswer: Only me");
    await waitFor(() => expect(screen.queryByText("Claude's questions")).toBeNull());
    // AI-863: the redraft ran as a streamed turn, so the conversation shows it.
    expect(screen.getByText("Settled.")).toBeTruthy();
    expect(screen.getByText(/^Next: accept to create the epics and tickets/)).toBeTruthy();
    expect(await harness.tracker.listTickets("ai")).toEqual([]);

    await harness.user.click(screen.getByRole("button", { name: "Start over" }));
    await waitFor(() =>
      expect(screen.queryByRole("region", { name: "Proposal so far" })).toBeNull(),
    );
    expect((await harness.tracker.getProject("ai"))!.milestoneInterview).toBeNull();
  });

  it("GivenADraftWithQuestions_ThenTheInboxListsItAndLinksToTheMilestone", async () => {
    const model = new InMemoryChatModel({
      chunks: ["One question."],
      usage,
      toolInput: proposal("Weekly email", [question("Which day?", true)]),
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    await screen.findByRole("region", { name: "Claude's questions" });
    await harness.router.navigate({ href: "/all/inbox" });
    const waiting = await screen.findByRole("region", { name: "Milestone drafts" }, PAGE_LOAD);
    const link = within(waiting).getByRole("link", { name: /M1: Summaries/ });
    expect(link.textContent).toContain("1 question from Claude, 1 required");
    expect(link.getAttribute("href")).toBe("/p/ai/m/m1");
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
    expect(screen.getByText(/Accept creates 1 epic on this milestone and 1 ticket/)).toBeTruthy();
    await harness.user.click(
      screen.getByRole("button", { name: "Accept: create 1 epic and 1 ticket" }),
    );

    expect(await screen.findByText(/Created 1 epic and 1 ticket: AI-1\./)).toBeTruthy();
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

  it("GivenAProposalWithAnOverview_ThenItLeadsWithWhatWhyHow_AndStoriesAreRowsThatOpen_AndAcceptedEpicsListTheirTickets", async () => {
    const overview = {
      what: "Andy gets weekly totals by email.",
      why: "He stops opening the app to check.",
      how: "Query first, then the email.",
    };
    const model = new InMemoryChatModel({
      chunks: ["Ready."],
      usage,
      toolInput: { overview, ...proposal("Weekly email", []) },
    });
    const harness = await page(model);
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    const proposed = await screen.findByRole("region", { name: "Proposal so far" });

    // AI-637: the milestone's what, why and how lead; the summary is folded under Draft notes.
    const lead = within(proposed).getByRole("region", { name: "Milestone overview" });
    expect(within(lead).getByText("What")).toBeTruthy();
    expect(within(lead).getByText(overview.why)).toBeTruthy();
    expect(within(lead).getByText(overview.how)).toBeTruthy();
    expect(within(proposed).getByText(/^Draft notes/)).toBeTruthy();

    // Each epic's stories are rows: title, type, size and first sentence; a row opens to its checks.
    const rows = within(proposed).getByRole("list", { name: "Tickets of 1. Weekly email" });
    expect(within(proposed).getByText("1 ticket · 1 S · 1 feature")).toBeTruthy();
    const row = within(rows).getByRole("button", { name: /Totals query/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(within(rows).queryByRole("list", { name: "Acceptance criteria" })).toBeNull();
    await harness.user.click(row);
    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(rows).getByText("WHEN a week ends the system shall store its totals"),
    ).toBeTruthy();

    // Accepted: the milestone's epic lists its tickets as rows, each linking to the ticket.
    await harness.user.click(
      screen.getByRole("button", { name: "Accept: create 1 epic and 1 ticket" }),
    );
    await screen.findByText(/Created 1 epic and 1 ticket/);
    await harness.user.click(await screen.findByRole("button", { name: "Tickets (1)" }, PAGE_LOAD));
    const epicTickets = await screen.findByRole("list", { name: "Tickets of this epic" });
    const link = await within(epicTickets).findByRole("link", { name: /Totals query/ });
    expect(link.textContent).toMatch(/^AI-\d+: Totals query$/);
    expect(await within(epicTickets).findByText("Sum the week.")).toBeTruthy();
  });

  it("GivenATaskQueue_WhenAndyAccepts_ThenItReturnsAtOnce_AndTheTicketsLandInTheBackground", async () => {
    // AI-893: the accept is queued; the panel shows progress until the callback has run.
    const model = new InMemoryChatModel({
      chunks: ["Ready."],
      usage,
      toolInput: proposal("Weekly email", []),
    });
    const harness = await page(model, "/p/ai/m/m1", new InMemoryWatchdogQueue());
    const form = await screen.findByRole("form", { name: "Interview with Claude" });
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    await harness.user.click(
      screen.getByRole("button", { name: "Accept: create 1 epic and 1 ticket" }),
    );

    expect(
      await screen.findByText(/Creating the proposal's tickets in the background: 0 of 2/),
    ).toBeTruthy();
    expect(await harness.tracker.listTickets("ai")).toHaveLength(0);

    await harness.deliverQueuedAccepts();
    expect(
      await screen.findByText(/Accepted\. The tickets are created in the background/),
    ).toBeTruthy();
    const tickets = await harness.tracker.listTickets("ai");
    expect(tickets.map((t) => t.title).sort()).toEqual(["Totals query", "Weekly email"]);
    expect(await screen.findAllByText(/Weekly email/)).not.toHaveLength(0);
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
      "/p/ai/settings#models",
    );
    expect(screen.queryByRole("form", { name: "Interview with Claude" })).toBeNull();
  });

  it("GivenAMilestoneNotApproved_ThenThereIsNoInterview", async () => {
    await page(undefined, "/p/ai/m/m3");
    expect(screen.queryByRole("heading", { name: "Interview with Claude" })).toBeNull();
  });

  it("GivenAnApprovedMilestoneWithNoEpics_ThenTheRoadmapAndItsPageLeadIntoTheInterview", async () => {
    const model = new InMemoryChatModel({ chunks: ["Hi."], usage, toolInput: proposal("E", []) });
    const harness = await page(model, "/p/ai/board/plan");
    const row = () => document.querySelector('[data-milestone="m1"]') as HTMLElement;
    const lead = await within(row()).findByRole("link", { name: "Interview with Claude" });
    expect(lead.getAttribute("href")).toBe("/p/ai/m/m1#milestone-interview");
    // AI-536: the workflow strip leads; Andy's move is the interview.
    expect(row().textContent).toContain("Your move: No epics yet.");
    // Not reviewed: its strip asks for the approval, not the interview.
    const later = document.querySelector('[data-milestone="m3"]') as HTMLElement;
    expect(within(later).getByRole("region", { name: "Workflow" }).dataset.workflowStep).toBe(
      "approve",
    );

    await harness.user.click(lead);
    const form = await screen.findByRole("form", { name: "Interview with Claude" }, PAGE_LOAD);
    expect(screen.getAllByRole("region", { name: "Workflow" })).toHaveLength(1);
    await harness.user.click(within(form).getByRole("button", { name: "Start the interview" }));
    await screen.findByRole("region", { name: "Proposal so far" });
    // Under way with a proposal: the step reopens it; the other milestone waits for this one.
    expect(await screen.findByText(/Proposal ready: 1 epic/)).toBeTruthy();
    await harness.router.navigate({ href: "/p/ai/board/plan" });
    const accept = await within(row()).findByRole("link", { name: "Accept the proposal" });
    expect(accept.getAttribute("href")).toBe("/p/ai/m/m1#milestone-interview");
    const other = document.querySelector('[data-milestone="m2"]') as HTMLElement;
    expect(other.textContent).toContain("the one for M1: Summaries is under way");
  });

  it("GivenChatOff_ThenTheNextStepSaysWhy_LinksToRouting_AndOffersBreakdown", async () => {
    await page(undefined, "/p/ai/board/plan");
    const row = document.querySelector('[data-milestone="m1"]') as HTMLElement;
    expect(await within(row).findByText(/Chat with Claude is off:/)).toBeTruthy();
    expect(
      within(row).getByRole("link", { name: "Turn chat on in Model routing" }).getAttribute("href"),
    ).toBe("/p/ai/settings#models");
  });

  it("GivenAMilestoneWithEpics_ThenTheRoadmapAndItsPageStillLinkItsInterview", async () => {
    const model = new InMemoryChatModel({ chunks: ["Hi."], usage, toolInput: proposal("E", []) });
    const harness = await page(model, "/p/ai/board/plan");
    const epic = await harness.tracker.createTicket(
      "ai",
      { title: "Totals", type: "epic" },
      "andy",
    );
    await harness.tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m1" } }, "andy");
    await harness.queryClient.invalidateQueries();
    const row = () => document.querySelector('[data-milestone="m1"]') as HTMLElement;
    // AI-536: its epic has no tickets, so drafting them leads; the interview stays as Refine.
    const lead = await within(row()).findByRole("link", { name: `Draft tickets for ${epic.key}` });
    expect(lead.getAttribute("href")).toBe(`/p/ai/t/${epic.key}#breakdown`);
    const refine = within(row()).getByRole("link", { name: "Interview with Claude" });
    expect(refine.getAttribute("href")).toBe("/p/ai/m/m1#milestone-interview");
    expect(row().textContent).toContain("Refine: Interview with Claude to refine it");
    expect(row().textContent).not.toContain("No epics yet");

    await harness.router.navigate({ href: "/p/ai/m/m1" });
    const summary = await screen.findByRole("region", { name: "Summary" }, PAGE_LOAD);
    expect(
      (await within(summary).findByRole("link", { name: "Interview with Claude" })).getAttribute(
        "href",
      ),
    ).toBe("/p/ai/m/m1#milestone-interview");
  });
});

/** AI-622: the roadmap's decision pane holds a milestone's interview and its case. */
describe("roadmap decision pane (AI-622)", () => {
  it("GivenChatOnAndAnApprovedMilestoneWithNoEpics_WhenItIsPicked_ThenThePaneHoldsItsInterview", async () => {
    const model = new InMemoryChatModel({ chunks: ["Hi."], usage, toolInput: proposal("E", []) });
    await page(model, "/p/ai/board/plan?sel=m:m1");

    const pane = await screen.findByRole(
      "complementary",
      { name: "Next decision: M1: Summaries" },
      PAGE_LOAD,
    );
    const section = await within(pane).findByRole(
      "region",
      { name: "Interview with Claude" },
      PAGE_LOAD,
    );
    expect(
      await within(section).findByRole("form", { name: "Interview with Claude" }, PAGE_LOAD),
    ).toBeTruthy();
  });

  it("GivenANotReviewedMilestone_WhenItIsPicked_ThenItsCaseShowsOnce_InThePane_AndNoInterview", async () => {
    await page(undefined, "/p/ai/board/plan?sel=m:m3");

    const pane = await screen.findByRole(
      "complementary",
      { name: "Next decision: M3: Later" },
      PAGE_LOAD,
    );
    await within(pane).findByRole("region", { name: "Case for M3: Later" });
    expect(screen.getAllByRole("region", { name: "Case for M3: Later" })).toHaveLength(1);
    expect(within(pane).queryByRole("region", { name: "Interview with Claude" })).toBeNull();
  });
});
