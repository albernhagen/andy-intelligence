import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import {
  InMemoryWatchdogQueue,
  type EpicBreakdownProposal,
  type MilestoneStatus,
} from "@andy/contracts";
import { DEFAULT_ROUTE } from "@andy/domain";
import { draftBlocker } from "@/components/EpicBreakdown";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/**
 * AI-383: the epic panel's breakdown (Draft tickets, the waiting draft with Approve and Send
 * back) and the inbox's "Epic breakdowns" section, against the in-process API.
 */

const AT = "2026-11-26T00:00:00.000Z";

const proposal: EpicBreakdownProposal = {
  summary: "Restore first, then alert.",
  tickets: [
    {
      title: "Restore drill **now**",
      type: "chore",
      size: "S",
      sizeReason: "One script.",
      body: "Restore last night's backup into a scratch project.",
      acceptanceCriteria: ["A restore finishes", "Its time is logged"],
      touches: ["infra/backup"],
      blockedBy: [],
    },
    {
      title: "Alert on a failed backup",
      type: "feature",
      size: "M",
      sizeReason: "New alert rule.",
      body: "Page when a backup fails.",
      acceptanceCriteria: ["A failed backup alerts"],
      touches: [],
      blockedBy: [0],
    },
  ],
  questions: [],
};

/** Set true to make the next reads of the epic's agent tasks fail (AI-438). */
const runsRead = { fail: false };
/** AI-894: auto-plan sweeps the page requested. */
const autoPlanKicks: string[] = [];

async function seeded(
  status: MilestoneStatus = "approved",
  path = "/",
  withRepo = false,
  queue?: InMemoryWatchdogQueue,
) {
  runsRead.fail = false;
  autoPlanKicks.length = 0;
  const h = renderApp(path, {
    ...(withRepo ? { githubConnected: true } : {}),
    ...(queue ? { watchdogQueue: queue } : {}),
    beforeFetch: async (request: Request) => {
      if (request.method === "POST" && new URL(request.url).pathname.endsWith("/auto-plan"))
        autoPlanKicks.push(request.url);
      if (
        runsRead.fail &&
        request.method === "GET" &&
        /\/runs$/.test(new URL(request.url).pathname)
      )
        throw new TypeError("network down");
    },
  });
  await h.tracker.createProject({
    name: "AI",
    key: "AI",
    ...(withRepo ? { repos: ["albernhagen/andy-intelligence"] } : {}),
  });
  await h.milestones.create({
    id: "m4",
    projectId: "ai",
    name: "M4: Epics",
    outcome: "Epics work",
    order: 4,
    status,
    createdAt: AT,
    updatedAt: AT,
  });
  const epic = await h.service.create("ai", { type: "epic", title: "Backups" }, "andy");
  await h.tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m4" } }, "andy");
  return { h, epic };
}

async function withWaiting(
  path = "/",
  drafted: EpicBreakdownProposal = proposal,
  queue?: InMemoryWatchdogQueue,
) {
  const s = await seeded("approved", path, false, queue);
  await s.h.epicBreakdowns.put(
    {
      projectId: "ai",
      epicId: s.epic.id,
      status: "proposed",
      proposal: drafted,
      proposedBy: "agent",
      proposedAt: AT,
      decidedBy: null,
      decidedAt: null,
      reason: null,
      ticketIds: [],
      questionIds: [],
      approvalLeaseUntil: null,
      approvalQueuedAt: null,
      toUpNext: false,
      splitKept: null,
      splitEpicIds: [],
      updatedAt: AT,
    },
    null,
  );
  await s.h.queryClient.invalidateQueries();
  return s;
}

/** AI-638: a draft that proposes two further epics. */
const splitting: EpicBreakdownProposal = {
  ...proposal,
  split: [
    { title: "Restore from any backup", outcome: "Andy restores any day's backup." },
    { title: "Report backup health weekly", outcome: "A weekly email shows backup health." },
  ],
};

async function openPanel(h: ReturnType<typeof renderApp>, key: string) {
  await h.router.navigate({ to: `/p/ai/t/${key}` });
  return screen.findByRole("region", { name: "Breakdown" }, PAGE_LOAD);
}

describe("epic breakdown on the epic panel (AI-383)", () => {
  it("GivenATopLevelEpicInAnApprovedMilestone_WhenAndyClicksDraftTickets_ThenTheAgentTaskIsRequestedAndTheApiMessageShows", async () => {
    const { h, epic } = await seeded();
    const section = await openPanel(h, epic.key);
    const button = await within(section).findByRole("button", { name: "Draft tickets" });
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(within(section).getByText(/An agent task drafts/)).toBeTruthy();

    await h.user.click(button);

    // The harness project has no repo, so the API refuses with its own message.
    expect(await within(section).findByText("project AI has no repo")).toBeTruthy();
  });

  it("GivenAnEpicInAParkedMilestone_WhenItsPanelOpens_ThenDraftTicketsIsDisabledWithTheReason", async () => {
    const { h, epic } = await seeded("parked");
    const section = await openPanel(h, epic.key);
    expect(
      (await within(section).findByRole("button", { name: "Draft tickets" })).hasAttribute(
        "disabled",
      ),
    ).toBe(true);
    expect(
      within(section).getByText(
        /Can't draft yet: M4: Epics is parked: approve it on the roadmap first\./,
      ),
    ).toBeTruthy();
    expect(
      within(section).getByRole("link", { name: "Open the roadmap" }).getAttribute("href"),
    ).toBe("/p/ai/board/plan");
  });

  it("GivenAStartableEpic_WhenTheTaskStarts_ThenThePanelLinksItAtOnceAndNoSecondRequestGoes", async () => {
    const { h, epic } = await seeded("approved", "/", true);
    const section = await openPanel(h, epic.key);
    const button = await within(section).findByRole("button", { name: "Draft tickets" });
    await h.user.click(button);
    const link = await within(section).findByRole("link", { name: "Agent task · plan-epic" });
    expect(within(section).queryByRole("button", { name: /Draft tickets/ })).toBeNull();
    const runs = (await h.runs.listForTicket("ai", epic.id)).filter((r) => r.step === "plan-epic");
    expect(runs).toHaveLength(1);
    expect(link.getAttribute("href")).toBe(`/p/ai/runs/${runs[0]!.id}`);
  });

  it("GivenTheAgentTasksReadFails_WhenThePanelOpens_ThenTheBoxShowsTheErrorWithRetry", async () => {
    const { h, epic } = await seeded();
    runsRead.fail = true;
    const section = await openPanel(h, epic.key);
    expect(await within(section).findByRole("alert")).toBeTruthy();
    runsRead.fail = false;
    await h.user.click(within(section).getByRole("button", { name: "Retry" }));
    expect(await within(section).findByRole("button", { name: "Draft tickets" })).toBeTruthy();
  });

  it("GivenAWaitingDraftOnScreen_WhenABackgroundReadFails_ThenTheDraftKeepsItsControls", async () => {
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    await within(section).findByRole("button", { name: "Approve: create 2 tickets" });
    runsRead.fail = true;
    await h.queryClient.refetchQueries({ queryKey: ["runs"] });
    expect(h.queryClient.getQueryCache().findAll({ queryKey: ["runs"] })[0]?.state.status).toBe(
      "error",
    );
    expect(within(section).getByRole("button", { name: "Approve: create 2 tickets" })).toBeTruthy();
    runsRead.fail = false;
  });

  it("GivenADraftWithAQuestion_WhenTheAgentTasksReadFails_ThenTheQuestionStaysAnswerableOnThePage", async () => {
    // AI-568: the page hides a breakdown's questions from its own lists only while the panel
    // shows the waiting draft; a failed read there keeps them on the page.
    const { h, epic } = await seeded();
    const text = "Copy to a second region?";
    const qs = await h.tracker.askQuestions(
      "ai",
      epic.id,
      [{ text, suggestedAnswer: "No", options: ["Yes", "No"] }],
      "system",
    );
    await h.epicBreakdowns.put(
      {
        projectId: "ai",
        epicId: epic.id,
        status: "proposed",
        proposal: {
          ...proposal,
          questions: [
            {
              question: text,
              required: true,
              context: "Changes the plan.",
              options: [
                { label: "Yes", consequence: "Adds a ticket." },
                { label: "No", consequence: "Keeps it small." },
              ],
              recommendation: { answer: "No", reason: "Smaller." },
            },
          ],
        },
        proposedBy: "agent",
        proposedAt: AT,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        ticketIds: [],
        questionIds: qs.map((q) => q.id),
        approvalLeaseUntil: null,
        approvalQueuedAt: null,
        toUpNext: false,
        splitKept: null,
        splitEpicIds: [],
        updatedAt: AT,
      },
      null,
    );
    runsRead.fail = true;
    const section = await openPanel(h, epic.key);
    expect(await within(section).findByRole("alert")).toBeTruthy();
    const open = await screen.findByRole("region", { name: "Open questions" });
    expect(await within(open).findByRole("article", { name: `Question: ${text}` })).toBeTruthy();
    expect(screen.queryByText("Answer them on the breakdown")).toBeNull();

    runsRead.fail = false;
    await h.user.click(within(section).getByRole("button", { name: "Retry" }));
    await within(section).findByRole("button", { name: "Approve: create 2 tickets" });
    await waitFor(() =>
      expect(screen.getAllByRole("article", { name: `Question: ${text}` })).toHaveLength(1),
    );
    expect(within(section).getByRole("article", { name: `Question: ${text}` })).toBeTruthy();
  });

  it("GivenAChildEpic_WhenItsPanelOpens_ThenThereIsNoBreakdown", async () => {
    const { h, epic } = await seeded();
    const child = await h.service.create(
      "ai",
      { type: "epic", title: "Restores", parentId: epic.id },
      "andy",
    );
    await h.router.navigate({ to: `/p/ai/t/${child.key}` });
    await screen.findByRole("region", { name: "Tickets" }, PAGE_LOAD);
    expect(screen.queryByRole("region", { name: "Breakdown" })).toBeNull();
  });

  it("GivenAPlanEpicTaskInFlight_WhenThePanelOpens_ThenItSaysTheTaskIsDraftingAndLinksIt", async () => {
    const { h, epic } = await seeded();
    const run = await h.runs.create({
      projectId: "ai",
      ticketId: epic.id,
      step: "plan-epic",
      route: DEFAULT_ROUTE,
      tier: null,
    });
    const section = await openPanel(h, epic.key);
    const link = await within(section).findByRole("link", { name: "Agent task · plan-epic" });
    expect(link.getAttribute("href")).toBe(`/p/ai/runs/${run.id}`);
    expect(within(section).queryByRole("button", { name: "Draft tickets" })).toBeNull();
  });

  it("GivenAWaitingDraft_WhenThePanelOpens_ThenEachTicketIsOneRowThatOpensToItsFieldsAsSafeMarkdown", async () => {
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    expect(await within(section).findByText("Restore first, then alert.")).toBeTruthy();
    // AI-636: totals over the rows; each row is title, type, size and a one-line preview.
    expect(within(section).getByText("2 tickets · 1 S, 1 M · 1 chore, 1 feature")).toBeTruthy();
    const first = within(section).getByRole("listitem", { name: "1. Restore drill **now**" });
    // Agent text renders as safe markdown (AI-543): the asterisks become bold.
    expect(within(first).getByText("now").tagName).toBe("STRONG");
    expect(within(first).getByText("Chore")).toBeTruthy();
    expect(within(first).getByText("S")).toBeTruthy();
    expect(
      within(first).getByText("Restore last night's backup into a scratch project."),
    ).toBeTruthy();
    const second = within(section).getByRole("listitem", { name: "2. Alert on a failed backup" });
    expect(within(second).getByText("Blocked by 1.")).toBeTruthy();
    // Details stay closed until the row opens.
    expect(within(first).queryByText("A restore finishes")).toBeNull();
    const toggle = within(first).getByRole("button", { expanded: false });
    await h.user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(within(first).getByText("A restore finishes")).toBeTruthy();
    expect(within(first).getByText("Touches: infra/backup")).toBeTruthy();
    await h.user.click(within(section).getByRole("button", { name: "Open all" }));
    expect(within(second).getByText("Blocked by: 1. Restore drill **now**")).toBeTruthy();
    await h.user.click(within(section).getByRole("button", { name: "Close all" }));
    expect(within(first).queryByText("A restore finishes")).toBeNull();
  });

  it("GivenADraftWithAnOverview_WhenThePanelOpens_ThenWhatWhyAndHowLeadAndTheSummaryFolds", async () => {
    const s = await seeded();
    await s.h.epicBreakdowns.put(
      {
        projectId: "ai",
        epicId: s.epic.id,
        status: "proposed",
        proposal: {
          ...proposal,
          overview: {
            what: "Backups restore on demand.",
            why: "A backup never restored is a guess.",
            how: "Drill a restore first, then alert on failures.",
          },
        },
        proposedBy: "agent",
        proposedAt: AT,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        ticketIds: [],
        questionIds: [],
        approvalLeaseUntil: null,
        approvalQueuedAt: null,
        toUpNext: false,
        splitKept: null,
        splitEpicIds: [],
        updatedAt: AT,
      },
      null,
    );
    await s.h.queryClient.invalidateQueries();
    const section = await openPanel(s.h, s.epic.key);
    const overview = await within(section).findByRole("region", { name: "Overview" });
    expect(within(overview).getByText("What")).toBeTruthy();
    expect(within(overview).getByText("Backups restore on demand.")).toBeTruthy();
    expect(within(overview).getByText("A backup never restored is a guess.")).toBeTruthy();
    expect(
      within(overview).getByText("Drill a restore first, then alert on failures."),
    ).toBeTruthy();
    // The overview comes before the drafted tickets.
    const list = within(section).getByRole("list", { name: "Drafted tickets" });
    expect(overview.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(section).getByText(/^Draft notes/)).toBeTruthy();
  });

  it("GivenAnOlderDraftWithNoOverview_WhenThePanelOpens_ThenTheEpicOutcomeIsTheWhat", async () => {
    const { h, epic } = await withWaiting();
    await h.tracker.updateTicket(
      "ai",
      epic.id,
      { fields: { outcome: "Backups restore on demand." } },
      "andy",
    );
    await h.queryClient.invalidateQueries();
    const section = await openPanel(h, epic.key);
    const overview = await within(section).findByRole("region", { name: "Overview" });
    expect(await within(overview).findByText("Backups restore on demand.")).toBeTruthy();
    expect(within(overview).queryByText("Why")).toBeNull();
    expect(within(section).queryByText(/^Draft notes/)).toBeNull();
  });

  it("GivenADraftWithQuestions_WhenItsPanelOpens_ThenEachQuestionSitsOnItsTicketAndAnswersInPlace", async () => {
    // AI-526: each question sits once, on the drafted ticket it names (or the whole epic), with
    // counts on top and on the ticket; answering in place updates them and offers the redraft.
    const s = await seeded();
    const decision = (question: string, required: boolean) => ({
      question,
      required,
      context: "Changes the plan.",
      options: [
        { label: "Yes", consequence: "Adds a ticket." },
        { label: "No", consequence: "Keeps it small." },
      ],
      recommendation: { answer: "No", reason: "Smaller." },
    });
    const region = "Copy to a second region?";
    const page = "Page on-call (ticket 2 Alert on a failed backup)?";
    const qs = await s.h.tracker.askQuestions(
      "ai",
      s.epic.id,
      [
        { text: region, suggestedAnswer: "No", options: ["Yes", "No"] },
        { text: page, suggestedAnswer: "No", options: ["Yes", "No"] },
      ],
      "system",
    );
    await s.h.epicBreakdowns.put(
      {
        projectId: "ai",
        epicId: s.epic.id,
        status: "proposed",
        proposal: { ...proposal, questions: [decision(region, true), decision(page, false)] },
        proposedBy: "agent",
        proposedAt: AT,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        ticketIds: [],
        questionIds: qs.map((q) => q.id),
        approvalLeaseUntil: null,
        approvalQueuedAt: null,
        toUpNext: false,
        splitKept: null,
        splitEpicIds: [],
        updatedAt: AT,
      },
      null,
    );
    const section = await openPanel(s.h, s.epic.key);
    const overview = await within(section).findByRole("region", { name: "Question progress" });
    expect(within(overview).getByText("0 of 2 questions answered")).toBeTruthy();
    expect(within(overview).getByText("1 required waits")).toBeTruthy();
    const jumps = within(overview).getByRole("list", { name: "Open questions" });
    expect(within(jumps).getAllByRole("link")).toHaveLength(2);
    expect(within(jumps).getByText("Whole epic · Required")).toBeTruthy();
    expect(within(jumps).getByText("On 2.")).toBeTruthy();

    // Each question shows once on the page: not again in the panel's own open questions.
    await within(section).findByRole("article", { name: `Question: ${page}` });
    expect(screen.getAllByRole("article", { name: `Question: ${region}` })).toHaveLength(1);
    expect(screen.getAllByRole("article", { name: `Question: ${page}` })).toHaveLength(1);
    expect(screen.getByText("on the drafted tickets wait for you.")).toBeTruthy();

    const epicWide = within(section).getByRole("region", {
      name: "Questions about the whole epic",
    });
    expect(within(epicWide).getByRole("article", { name: `Question: ${region}` })).toBeTruthy();
    expect(within(epicWide).getByText("Required")).toBeTruthy();
    const second = within(section).getByRole("listitem", { name: "2. Alert on a failed backup" });
    const onSecond = within(second).getByRole("group", {
      name: "Questions on 2. Alert on a failed backup",
    });
    expect(within(onSecond).getByRole("article", { name: `Question: ${page}` })).toBeTruthy();
    expect(within(second).getByText("1 question open")).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Redraft with answers" })).toBeNull();

    await s.h.tracker.answerQuestion(qs[0]!.id, "Yes", "ui", "andy");
    await s.h.queryClient.invalidateQueries();

    expect(await within(overview).findByText("1 of 2 questions answered")).toBeTruthy();
    expect(within(epicWide).getByText("Yes")).toBeTruthy();
    expect(
      await within(section).findByRole("button", { name: "Redraft with answers" }),
    ).toBeTruthy();

    const card = within(onSecond).getByRole("article", { name: `Question: ${page}` });
    await s.h.user.click(within(card).getByRole("button", { name: "Yes" }));
    await s.h.user.click(within(card).getByRole("button", { name: "Answer" }));
    expect(await within(second).findByText("Questions answered")).toBeTruthy();
    expect(within(overview).getByText("2 of 2 questions answered")).toBeTruthy();
  });

  it("GivenWithdrawnQuestions_WhenTheEpicPanelOpens_ThenTheyAreHiddenUntilShown", async () => {
    // Andy (Dec 5): an earlier draft's withdrawn questions are history, hidden by default.
    const s = await seeded();
    const [kept, dropped] = await s.h.tracker.askQuestions(
      "ai",
      s.epic.id,
      [
        { text: "Keep nightly backups?", suggestedAnswer: "Yes", options: ["Yes", "No"] },
        { text: "Old draft's question?", suggestedAnswer: "No", options: ["Yes", "No"] },
      ],
      "system",
    );
    await s.h.tracker.answerQuestion(kept!.id, "Yes", "ui", "andy");
    await s.h.tracker.withdrawQuestion(dropped!.id, "system");
    await openPanel(s.h, s.epic.key);
    const list = await screen.findByRole("region", { name: "Questions" }, PAGE_LOAD);
    expect(
      await within(list).findByRole("article", { name: "Question: Keep nightly backups?" }),
    ).toBeTruthy();
    expect(
      within(list).queryByRole("article", { name: "Question: Old draft's question?" }),
    ).toBeNull();

    await s.h.user.click(within(list).getByRole("button", { name: "Show 1 withdrawn question" }));

    expect(
      within(list).getByRole("article", { name: "Question: Old draft's question?" }),
    ).toBeTruthy();
    expect(within(list).getByRole("button", { name: "Hide 1 withdrawn" })).toBeTruthy();
  });

  it("GivenAWaitingDraftThatAskedNothing_WhenItsPanelOpens_ThenItOffersRedraftWithQuestions", async () => {
    // AI-517: a draft from before AI-481 asked nothing; one click redrafts it to ask.
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    expect(await within(section).findByText(/This draft asked you no questions/)).toBeTruthy();
    const button = within(section).getByRole("button", { name: "Redraft with questions" });
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(within(section).getByText(/asks you its open decisions as questions/)).toBeTruthy();

    await h.user.click(button);

    // The harness project has no repo, so the API refuses with its own message.
    expect(await within(section).findByText("project AI has no repo")).toBeTruthy();
  });

  it("GivenAWaitingDraft_WhenAndyApproves_ThenTheTicketsAreCreatedUnderTheEpic", async () => {
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    await h.user.click(
      await within(section).findByRole("button", { name: "Approve: create 2 tickets" }),
    );
    await waitFor(async () =>
      expect(
        (await h.tracker.listTickets("ai"))
          .filter((t) => t.parentId === epic.id)
          .map((t) => [t.title, t.stage]),
      ).toEqual([
        ["Restore drill **now**", "backlog"],
        ["Alert on a failed backup", "backlog"],
      ]),
    );
    expect(await within(section).findByText("Approved: 2 tickets created in Ideas.")).toBeTruthy();
  });

  it("GivenAQueue_WhenAndyApproves_ThenProgressShowsUntilThePollSeesItFinishThenAutoPlanIsKicked", async () => {
    // AI-894: the approval returns at once; the tickets are created by the queued callback.
    const { h, epic } = await withWaiting("/", proposal, new InMemoryWatchdogQueue());
    const section = await openPanel(h, epic.key);
    await h.user.click(
      await within(section).findByRole("button", { name: "Approve: create 2 tickets" }),
    );

    expect(
      await within(section).findByText(/Creating tickets in the background: 0 of 2/),
    ).toBeTruthy();
    expect(within(section).queryByRole("button", { name: /Approve/ })).toBeNull();
    expect(within(section).queryByRole("button", { name: "Send back" })).toBeNull();
    expect(autoPlanKicks).toEqual([]);
    expect((await h.tracker.listTickets("ai")).filter((t) => t.parentId === epic.id)).toEqual([]);

    expect(await h.deliverQueued(new Date(Date.now() + 60_000))).toEqual([200]);
    // The next poll sees it finish.
    await h.queryClient.invalidateQueries({ queryKey: ["epic-breakdown"] });

    expect(
      await within(section).findByText("Approved: 2 tickets created in Ideas.", {}, PAGE_LOAD),
    ).toBeTruthy();
    await waitFor(() => expect(autoPlanKicks).toHaveLength(1));
  });

  it("GivenADraftProposingSplitEpics_WhenAndyUnticksOneAndApproves_ThenOnlyTheKeptEpicIsCreatedOnTheMilestone", async () => {
    // AI-638: each proposed epic shows with its outcome, ticked; approval creates the ticked ones.
    const { h, epic } = await withWaiting("/", splitting);
    const section = await openPanel(h, epic.key);
    const split = await within(section).findByRole("region", { name: "Proposed split epics" });
    expect(within(split).getByText("A weekly email shows backup health.")).toBeTruthy();
    await within(section).findByRole("button", { name: "Approve: create 2 tickets and 2 epics" });
    await h.user.click(
      within(split).getByRole("checkbox", { name: /Report backup health weekly/ }),
    );
    await h.user.click(
      within(section).getByRole("button", { name: "Approve: create 2 tickets and 1 epic" }),
    );
    await waitFor(async () =>
      expect(
        (await h.tracker.listTickets("ai"))
          .filter((t) => t.type === "epic" && t.id !== epic.id)
          .map((t) => [t.title, t.outcome, t.milestoneId]),
      ).toEqual([["Restore from any backup", "Andy restores any day's backup.", "m4"]]),
    );
    expect(await within(section).findByText(/1 split epic created on the milestone/)).toBeTruthy();
  });

  it("GivenAnUntickedSplitEpic_WhenANewDraftReplacesTheDraft_ThenEveryNewProposedEpicStartsTicked", async () => {
    const { h, epic } = await withWaiting("/", splitting);
    const section = await openPanel(h, epic.key);
    const split = await within(section).findByRole("region", { name: "Proposed split epics" });
    await h.user.click(
      within(split).getByRole("checkbox", { name: /Report backup health weekly/ }),
    );
    await within(section).findByRole("button", { name: "Approve: create 2 tickets and 1 epic" });

    const stored = (await h.epicBreakdowns.get("ai", epic.id))!;
    await h.epicBreakdowns.put(
      {
        ...stored,
        proposedAt: "2026-11-05T09:00:00.000Z",
        updatedAt: "2026-11-05T09:00:00.000Z",
        proposal: {
          ...splitting,
          split: [...splitting.split!, { title: "Verify backups nightly", outcome: "Checks run." }],
        },
      },
      stored.updatedAt,
    );
    await h.queryClient.invalidateQueries();

    expect(
      await within(section).findByRole("button", { name: "Approve: create 2 tickets and 3 epics" }),
    ).toBeTruthy();
  });

  it("GivenADraftProposingSplitEpics_WhenTheInboxOpens_ThenItsRowSaysSo", async () => {
    const { epic } = await withWaiting("/all/inbox", splitting);
    const section = await screen.findByRole("region", { name: "Answer and approve" }, PAGE_LOAD);
    const row = within(section).getByRole("button", { name: `${epic.key}: Backups` });
    expect(within(row).getByText("2 tickets drafted · 2 more epics proposed")).toBeTruthy();
  });

  it("GivenAWaitingDraft_WhenAndyTicksSendToUpNextAndApproves_ThenTheTicketsAreInUpNext", async () => {
    // AI-482, AI-639: the box sends `upNext: true`, so the tickets go on in draft order.
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    await h.user.click(await within(section).findByRole("checkbox", { name: /Send on to build/ }));
    await h.user.click(within(section).getByRole("button", { name: "Approve: create 2 tickets" }));
    await waitFor(async () =>
      expect(
        (await h.tracker.listTickets("ai"))
          .filter((t) => t.parentId === epic.id)
          .map((t) => [t.title, t.stage === "ready" || t.upNextRank !== null]),
      ).toEqual([
        ["Restore drill **now**", true],
        ["Alert on a failed backup", true],
      ]),
    );
    expect(
      await within(section).findByText(
        /Approved: 2 tickets created, sent on to Ready or Up next\./,
      ),
    ).toBeTruthy();
  });

  it("GivenAWaitingDraft_WhenAndySendsItBackWithANote_ThenTheNoteShowsAndDraftingCanStartAgain", async () => {
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    const sendBack = await within(section).findByRole("button", { name: "Send back" });
    expect(sendBack.hasAttribute("disabled")).toBe(true);

    await h.user.type(
      within(section).getByRole("textbox", { name: "Note for the next draft" }),
      "Split the alert",
    );
    await h.user.click(sendBack);

    expect(await within(section).findByText("Split the alert")).toBeTruthy();
    expect(
      within(section).getByRole("button", { name: "Draft tickets again" }).hasAttribute("disabled"),
    ).toBe(false);
    expect((await h.epicBreakdowns.get("ai", epic.id))?.status).toBe("rejected");
  });
});

describe("epic breakdowns in the inbox (AI-383, AI-535)", () => {
  /** The breakdown with one question naming drafted ticket 2, asked on the epic. */
  async function withAsking(path: string) {
    const s = await seeded("approved", path);
    const text = "Page on-call (ticket 2 Alert on a failed backup)?";
    const [q] = await s.h.tracker.askQuestions(
      "ai",
      s.epic.id,
      [{ text, suggestedAnswer: "No", options: ["Yes", "No"] }],
      "system",
    );
    await s.h.epicBreakdowns.put(
      {
        projectId: "ai",
        epicId: s.epic.id,
        status: "proposed",
        proposal: {
          ...proposal,
          questions: [
            {
              question: text,
              required: false,
              context: "Changes the alert.",
              options: [
                { label: "Yes", consequence: "Pages." },
                { label: "No", consequence: "Emails." },
              ],
              recommendation: { answer: "No", reason: "Quieter." },
            },
          ],
        },
        proposedBy: "agent",
        proposedAt: AT,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        ticketIds: [],
        questionIds: [q!.id],
        approvalLeaseUntil: null,
        approvalQueuedAt: null,
        toUpNext: false,
        splitKept: null,
        splitEpicIds: [],
        updatedAt: AT,
      },
      null,
    );
    await s.h.queryClient.invalidateQueries();
    return { ...s, q: q!, text };
  }

  it("GivenOnlyAWaitingDraft_WhenTheInboxOpens_ThenItIsARowAndDoesNotSayNothingNeedsYou", async () => {
    const { epic } = await withWaiting("/all/inbox");
    const section = await screen.findByRole("region", { name: "Answer and approve" }, PAGE_LOAD);
    const row = within(section).getByRole("button", { name: `${epic.key}: Backups` });
    expect(within(row).getByText("2 tickets drafted")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
  });

  it("GivenAnEpicWithQuestionsAndAWaitingDraft_WhenTheInboxOpens_ThenItIsListedOnceWithItsQuestions", async () => {
    const { epic } = await withAsking("/p/ai/inbox");
    const section = await screen.findByRole("region", { name: "Answer and approve" }, PAGE_LOAD);
    const row = within(section).getByRole("button", { name: `${epic.key}: Backups` });
    expect(within(row).getByText("2 tickets drafted · 1 question")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: `${epic.key}: Backups` })).toHaveLength(1);
    expect(screen.getByRole("heading", { name: /Needs you/ }).textContent).toBe("Needs you 1");
  });

  it("GivenAWaitingDraftWithAQuestion_WhenPickedInTheInbox_ThenTheQuestionAnswersOnItsDraftedTicketInPlace", async () => {
    const { h, epic, q } = await withAsking("/p/ai/inbox");
    const detail = await screen.findByRole("article", { name: `${epic.key}: Backups` }, PAGE_LOAD);
    const breakdown = await within(detail).findByRole("region", { name: "Breakdown" }, PAGE_LOAD);
    const onTicket = await within(breakdown).findByRole(
      "group",
      { name: "Questions on 2. Alert on a failed backup" },
      PAGE_LOAD,
    );
    await h.user.click(within(onTicket).getByRole("button", { name: /^No/ }));
    await h.user.click(within(onTicket).getByRole("button", { name: "Answer" }));
    await waitFor(async () => expect((await h.tracker.getQuestion(q.id))?.status).toBe("answered"));
    expect(h.router.state.location.pathname).toBe("/p/ai/inbox");
  });

  it("GivenAWaitingDraft_WhenAndyApprovesItInTheInbox_ThenTicketsAreCreatedAndTheRowLeaves", async () => {
    const { h, epic } = await withWaiting("/p/ai/inbox");
    const detail = await screen.findByRole("article", { name: `${epic.key}: Backups` }, PAGE_LOAD);
    const approve = await within(detail).findByRole("button", { name: /^Approve/ }, PAGE_LOAD);

    await h.user.click(approve);

    await waitFor(async () =>
      expect((await h.epicBreakdowns.get("ai", epic.id))?.status).toBe("approved"),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: `${epic.key}: Backups` })).toBeNull(),
    );
    expect(h.router.state.location.pathname).toBe("/p/ai/inbox");
  });

  it("GivenAQueue_WhenAndyApprovesItInTheInbox_ThenTheRowShowsProgressUntilTheTicketsExist", async () => {
    const { h, epic } = await withWaiting("/p/ai/inbox", proposal, new InMemoryWatchdogQueue());
    const detail = await screen.findByRole("article", { name: `${epic.key}: Backups` }, PAGE_LOAD);
    await h.user.click(await within(detail).findByRole("button", { name: /^Approve/ }, PAGE_LOAD));

    expect(
      await within(detail).findByText(/Creating tickets in the background: 0 of 2/),
    ).toBeTruthy();

    await h.deliverQueued(new Date(Date.now() + 60_000));
    await h.queryClient.invalidateQueries({ queryKey: ["epic-breakdown"] });
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: `${epic.key}: Backups` })).toBeNull(),
    );
    expect(h.router.state.location.pathname).toBe("/p/ai/inbox");
  });

  it("GivenOnlyAWaitingDraft_WhenAnyScreenShows_ThenTheHeaderAndInboxCountIt", async () => {
    await withWaiting("/all/inbox");
    await screen.findByRole("region", { name: "Answer and approve" }, PAGE_LOAD);
    // AI-478: a waiting draft is one in every Needs-you number, so it never reads 0.
    expect(screen.getByRole("heading", { name: /Needs you/ }).textContent).toBe("Needs you 1");
    expect(
      await screen.findByRole("link", { name: "Inbox 1 waiting on you" }, PAGE_LOAD),
    ).toBeTruthy();
  });
});

describe("waiting drafts on the roadmap (AI-478)", () => {
  it("GivenAWaitingDraft_WhenTheRoadmapOpens_ThenItsMilestoneAndEpicRowsLinkToTheEpicToApprove", async () => {
    const { epic } = await withWaiting("/p/ai/board/plan");
    // AI-536: the milestone's workflow strip leads to the epic's draft to approve.
    const link = await screen.findByRole(
      "link",
      { name: `Approve ${epic.key}'s 2 tickets` },
      PAGE_LOAD,
    );
    expect(link.getAttribute("href")).toBe(`/p/ai/t/${epic.key}#breakdown`);

    // AI-621: M4 is the milestone being worked, so its row is open already.
    const chip = await screen.findByRole("link", { name: "2 tickets drafted: review and approve" });
    expect(chip.getAttribute("href")).toBe(`/p/ai/t/${epic.key}`);
  });
});

describe("draftBlocker (AI-383)", () => {
  const epic = { key: "AI-1", stage: "backlog" as const, archived: false, milestoneId: "m4" };
  const approved = {
    id: "m4",
    projectId: "ai",
    name: "M4: Epics",
    outcome: "Epics work",
    order: 4,
    status: "approved" as const,
    createdAt: AT,
    updatedAt: AT,
  };

  it("GivenNoMilestone_WhenChecked_ThenItAsksForOne", () => {
    expect(draftBlocker({ ...epic, milestoneId: null }, [approved])).toBe(
      "Pick a milestone for this epic first.",
    );
  });

  it("GivenADoneEpic_WhenChecked_ThenItSaysSo", () => {
    expect(draftBlocker({ ...epic, stage: "done" }, [approved])).toBe("AI-1 is done.");
  });

  it("GivenAnApprovedMilestoneAndNoDrafts_WhenChecked_ThenNothingBlocks", () => {
    expect(draftBlocker(epic, [approved])).toBeNull();
  });
});
