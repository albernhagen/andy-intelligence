import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import type { EpicBreakdownProposal, MilestoneStatus } from "@andy/contracts";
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

async function seeded(status: MilestoneStatus = "approved", path = "/", withRepo = false) {
  runsRead.fail = false;
  const h = renderApp(path, {
    ...(withRepo ? { githubConnected: true } : {}),
    beforeFetch: async (request: Request) => {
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

async function withWaiting(path = "/") {
  const s = await seeded("approved", path);
  await s.h.epicBreakdowns.put(
    {
      projectId: "ai",
      epicId: s.epic.id,
      status: "proposed",
      proposal,
      proposedBy: "agent",
      proposedAt: AT,
      decidedBy: null,
      decidedAt: null,
      reason: null,
      ticketIds: [],
      questionIds: [],
      approvalLeaseUntil: null,
      toUpNext: false,
      updatedAt: AT,
    },
    null,
  );
  await s.h.queryClient.invalidateQueries();
  return s;
}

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
    expect(within(section).getByText(/An agent drafts this epic's tickets/)).toBeTruthy();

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
    ).toBe("/p/ai/roadmap");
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

  it("GivenAWaitingDraft_WhenThePanelOpens_ThenEachTicketShowsItsFieldsAsPlainText", async () => {
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    expect(await within(section).findByText("Restore first, then alert.")).toBeTruthy();
    const first = within(section).getByRole("listitem", { name: "1. Restore drill **now**" });
    // Agent text is never markdown: the asterisks stay.
    expect(within(first).getByText("Restore drill **now**")).toBeTruthy();
    expect(within(first).getByText("Chore")).toBeTruthy();
    expect(within(first).getByText("S")).toBeTruthy();
    expect(within(first).getByText("A restore finishes")).toBeTruthy();
    expect(within(first).getByText("Touches: infra/backup")).toBeTruthy();
    const second = within(section).getByRole("listitem", { name: "2. Alert on a failed backup" });
    expect(within(second).getByText("Blocked by: 1. Restore drill **now**")).toBeTruthy();
  });

  it("GivenADraftWithQuestions_WhenTheRequiredOneIsAnswered_ThenTheBoxShowsAnswersAndRedraftWithAnswers", async () => {
    // AI-481: the draft's open decisions, each Required or Optional, with its answer or default.
    const s = await seeded();
    const decision = (question: string, required: boolean) => ({
      question,
      required,
      context: "Changes two tickets.",
      options: [
        { label: "Yes", consequence: "Adds a ticket." },
        { label: "No", consequence: "Keeps it small." },
      ],
      recommendation: { answer: "No", reason: "Smaller." },
    });
    const qs = await s.h.tracker.askQuestions(
      "ai",
      s.epic.id,
      [
        { text: "Copy to a second region?", suggestedAnswer: "No", options: ["Yes", "No"] },
        { text: "Page on-call?", suggestedAnswer: "No", options: ["Yes", "No"] },
      ],
      "system",
    );
    await s.h.epicBreakdowns.put(
      {
        projectId: "ai",
        epicId: s.epic.id,
        status: "proposed",
        proposal: {
          ...proposal,
          questions: [decision("Copy to a second region?", true), decision("Page on-call?", false)],
        },
        proposedBy: "agent",
        proposedAt: AT,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        ticketIds: [],
        questionIds: qs.map((q) => q.id),
        approvalLeaseUntil: null,
        toUpNext: false,
        updatedAt: AT,
      },
      null,
    );
    const section = await openPanel(s.h, s.epic.key);
    const list = await within(section).findByRole("list", { name: "Breakdown questions" });
    expect(within(list).getByText("Required")).toBeTruthy();
    expect(within(list).getByText("Optional")).toBeTruthy();
    expect(within(list).getAllByText("Waiting for you; the draft uses: No")).toHaveLength(2);
    expect(within(section).getByText(/1 required question waits for you/)).toBeTruthy();
    expect(within(section).queryByRole("button", { name: "Redraft with answers" })).toBeNull();

    await s.h.tracker.answerQuestion(qs[0]!.id, "Yes", "ui", "andy");
    await s.h.queryClient.invalidateQueries();

    expect(await within(section).findByText("Answered: Yes")).toBeTruthy();
    expect(
      await within(section).findByRole("button", { name: "Redraft with answers" }),
    ).toBeTruthy();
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

  it("GivenAWaitingDraft_WhenAndyTicksSendToUpNextAndApproves_ThenTheTicketsAreInUpNext", async () => {
    // AI-482: the box sends `upNext: true`, so auto-refine takes the tickets in draft order.
    const { h, epic } = await withWaiting();
    const section = await openPanel(h, epic.key);
    await h.user.click(await within(section).findByRole("checkbox", { name: /Send to Up next/ }));
    await h.user.click(within(section).getByRole("button", { name: "Approve: create 2 tickets" }));
    await waitFor(async () =>
      expect(
        (await h.tracker.listTickets("ai"))
          .filter((t) => t.parentId === epic.id)
          .map((t) => [t.title, t.upNextRank !== null]),
      ).toEqual([
        ["Restore drill **now**", true],
        ["Alert on a failed backup", true],
      ]),
    );
    expect(
      await within(section).findByText("Approved: 2 tickets created in Up next."),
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

describe("epic breakdowns in the inbox (AI-383)", () => {
  it("GivenOnlyAWaitingDraft_WhenTheInboxOpens_ThenItLinksToTheEpicAndDoesNotSayNothingNeedsYou", async () => {
    const { epic } = await withWaiting("/all/inbox");
    const section = await screen.findByRole("region", { name: "Epic breakdowns" }, PAGE_LOAD);
    const link = within(section).getByRole("link", { name: /Backups/ });
    expect(link.getAttribute("href")).toBe(`/p/ai/t/${epic.key}`);
    expect(within(section).getByText("2 tickets drafted, waiting for you")).toBeTruthy();
    expect(screen.queryByText("Nothing needs you.")).toBeNull();
  });

  it("GivenOnlyAWaitingDraft_WhenAnyScreenShows_ThenTheHeaderAndInboxCountIt", async () => {
    await withWaiting("/all/inbox");
    await screen.findByRole("region", { name: "Epic breakdowns" }, PAGE_LOAD);
    // AI-478: a waiting draft is one in every Needs-you number, so it never reads 0.
    expect(screen.getByRole("heading", { name: /Needs you/ }).textContent).toBe("Needs you 1");
    expect(
      await screen.findByRole("link", { name: "Inbox 1 waiting on you" }, PAGE_LOAD),
    ).toBeTruthy();
  });
});

describe("waiting drafts on the roadmap (AI-478)", () => {
  it("GivenAWaitingDraft_WhenTheRoadmapOpens_ThenItsMilestoneAndEpicRowsLinkToTheEpicToApprove", async () => {
    const { h, epic } = await withWaiting("/p/ai/roadmap");
    // AI-536: the milestone's workflow strip leads to the epic's draft to approve.
    const link = await screen.findByRole(
      "link",
      { name: `Approve ${epic.key}'s 2 tickets` },
      PAGE_LOAD,
    );
    expect(link.getAttribute("href")).toBe(`/p/ai/t/${epic.key}#breakdown`);

    await h.user.click(screen.getByRole("button", { name: /M4: Epics/ }));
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
