import {
  InMemoryEpicBreakdownStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryWatchdogQueue,
  type EpicBreakdownProposal,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/**
 * AI-383: epic breakdowns over REST and MCP, in-process (ADR-0148 parity): the same service, the
 * same refusals. GitHub is faked, as in project-task-tools.test.ts.
 */

const PUBLIC_URL = "http://localhost";

const proposal: EpicBreakdownProposal = {
  summary: "Form first, then the list.",
  tickets: [
    {
      title: "Log a run",
      type: "feature",
      size: "S",
      sizeReason: "One form.",
      body: "A form that saves a run.",
      acceptanceCriteria: ["When Andy saves a run, the system shall list it."],
      touches: ["apps/web/**"],
      blockedBy: [],
    },
    {
      title: "List runs",
      type: "feature",
      size: "S",
      sizeReason: "One list.",
      body: "The list.",
      acceptanceCriteria: ["When Andy opens runs, the system shall list them newest first."],
      touches: [],
      blockedBy: [0],
    },
  ],
  questions: [],
};

async function setup({ approved = true, queue = null as InMemoryWatchdogQueue | null } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const milestones = new InMemoryMilestoneStore();
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      milestones,
      epicBreakdowns: new InMemoryEpicBreakdownStore(),
      ...(queue
        ? {
            watchdog: {
              queue,
              publicUrl: PUBLIC_URL,
              invokerEmail: "tasks-invoker@example.iam.gserviceaccount.com",
              verifyInvokerToken: async (jwt: string) => {
                if (jwt !== "invoker") throw new Error("bad token");
              },
            },
          }
        : {}),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await t.tracker.updateProject(project.id, { runsAtOnce: 4 });
  const epic = await t.tracker.createTicket(
    project.id,
    { type: "epic", title: "M1: Log runs", outcome: "Andy logs a run." },
    "andy",
  );
  await milestones.create({
    id: "m1",
    projectId: project.id,
    name: "M1: Log runs",
    outcome: "Andy logs a run.",
    order: 0,
    status: approved ? "approved" : "not_reviewed",
    createdAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
  });
  await t.tracker.updateTicket(project.id, epic.id, { fields: { milestoneId: "m1" } }, "andy");
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  const base = `/api/projects/${project.id}/tickets/${epic.id}/breakdown`;
  const rest = async (path: string, body?: unknown) => {
    const res = await t.call(
      `${base}${path}`,
      body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { status: res.status, json: (await res.json()) as any };
  };
  const children = async () =>
    (await t.tracker.listTickets(project.id)).filter((x) => x.parentId === epic.id);
  return { t, mcp, rest, project, epic, children };
}

describe("epic breakdowns over MCP and REST (AI-383)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAnEpicInAnApprovedMilestone_WhenAndyStartsOverMcp_ThenARunOnTheEpicAndASecondIsRefusedOnBothSides", async () => {
    const { t, mcp, rest, project, epic } = await setup();

    const started = await mcp("start_epic_breakdown", { ticket: epic.key });
    expect(started.isError).toBe(false);
    const [run] = await t.runs.listActive(project.id);
    expect(run).toMatchObject({ ticketId: epic.id, step: "plan-epic", status: "queued" });
    expect(t.host.workflowRuns.size).toBe(1);

    const second = await rest("/agent-task", {});
    expect(second.status).toBe(409);
    const viaMcp = await mcp("start_epic_breakdown", { ticket: epic.key });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.text).toContain(second.json.error);
  });

  it("GivenAMilestoneNotApproved_WhenStarted_ThenRefusedWithTheReasonOnBothSides", async () => {
    const { mcp, rest, epic } = await setup({ approved: false });

    const viaRest = await rest("/agent-task", {});
    expect(viaRest.status).toBe(409);
    expect(viaRest.json.error).toContain("is not approved");
    const viaMcp = await mcp("start_epic_breakdown", { ticket: epic.key });
    expect(viaMcp.isError).toBe(true);
    expect(viaMcp.text).toContain("is not approved");
  });

  it("GivenASubmittedBreakdown_WhenListedAndApprovedOverMcp_ThenItShowsInNeedsYouAndTheTicketsAreSentOn", async () => {
    const { t, mcp, rest, epic, children } = await setup();

    const submitted = await rest("", proposal);
    expect(submitted.status).toBe(201);
    expect(submitted.json).toMatchObject({ status: "proposed" });

    const inbox = await mcp("list_needs_me");
    expect(inbox.data.epicBreakdowns).toEqual([
      expect.objectContaining({ epicKey: epic.key, epicTitle: "M1: Log runs" }),
    ]);
    // AI-478: the waiting draft counts in the header's number, so it never reads 0.
    expect(inbox.data.counts).toMatchObject({ decisions: 1, total: inbox.data.counts.tickets + 1 });
    const overview = await mcp("status");
    expect(overview.data.needsYou.epicBreakdowns).toBe(1);
    const waiting = await t.call("/api/epic-breakdowns/waiting");
    expect(waiting.status).toBe(200);
    // The same list; MCP adds each question's drafted tickets (AI-526), marked inferred (AI-568),
    // and the epic's open questions (AI-535).
    expect(await waiting.json()).toEqual(
      inbox.data.epicBreakdowns.map(
        ({
          questionTickets: _,
          questionTicketsNote: __,
          questions: ___,
          ...w
        }: {
          questionTickets: unknown;
          questionTicketsNote: unknown;
          questions: unknown;
        }) => w,
      ),
    );
    expect(inbox.data.epicBreakdowns[0].questionTicketsNote).toMatch(/question's wording/);

    // AI-639: upNext defaults to true over MCP, so tickets that meet the Definition of Ready
    // go straight to Ready.
    const approved = await mcp("approve_epic_breakdown", { ticket: epic.key });
    expect(approved.isError).toBe(false);
    const made = await children();
    expect(made.map((c) => [c.title, c.stage, c.upNextRank])).toEqual([
      ["Log a run", "ready", null],
      ["List runs", "ready", null],
    ]);
    expect(made[1]!.blockedBy).toEqual([made[0]!.key]);
    expect((await rest("")).json.breakdown).toMatchObject({ status: "approved" });
    expect((await mcp("list_needs_me")).data.epicBreakdowns).toEqual([]);
  });

  it("GivenASubmittedBreakdown_WhenApprovedOverMcpWithUpNextFalse_ThenTheTicketsLandInIdeas", async () => {
    const { mcp, epic, children } = await setup();
    await mcp("submit_epic_breakdown", { ticket: epic.key, breakdown: proposal });

    const approved = await mcp("approve_epic_breakdown", { ticket: epic.key, upNext: false });

    expect(approved.isError).toBe(false);
    expect(approved.data.breakdown).toMatchObject({ status: "approved", toUpNext: false });
    const made = await children();
    expect(made.map((c) => [c.stage, c.upNextRank])).toEqual([
      ["backlog", null],
      ["backlog", null],
    ]);
  });

  it("GivenSplitEpics_WhenApprovedOverMcpKeepingOne_ThenOnlyThatEpicIsCreatedOnTheMilestone_AI638", async () => {
    const { mcp, epic } = await setup();
    const split = [
      { title: "Share runs with friends", outcome: "A friend sees Andy's runs." },
      { title: "Plan weekly mileage", outcome: "Andy sets a weekly goal." },
    ];
    await mcp("submit_epic_breakdown", { ticket: epic.key, breakdown: { ...proposal, split } });

    const approved = await mcp("approve_epic_breakdown", { ticket: epic.key, split: [1] });

    expect(approved.isError).toBe(false);
    expect(approved.data.epics.map((e: { title: string }) => e.title)).toEqual([
      "Plan weekly mileage",
    ]);
    expect(approved.data.epics[0]).toMatchObject({
      type: "epic",
      parentId: null,
      milestoneId: "m1",
    });
    expect(approved.data.breakdown).toMatchObject({ splitKept: [1] });
  });

  it("GivenASubmittedBreakdown_WhenSentBackOverRest_ThenNothingIsCreatedAndMcpCantDecideItAgain", async () => {
    const { mcp, rest, epic, children } = await setup();
    await mcp("submit_epic_breakdown", { ticket: epic.key, breakdown: proposal });

    const sent = await rest("/decision", { decision: "rejected", reason: "Split the form." });
    expect(sent.status).toBe(200);
    expect(sent.json.breakdown).toMatchObject({ status: "rejected", reason: "Split the form." });
    expect(await children()).toEqual([]);

    const again = await mcp("reject_epic_breakdown", { ticket: epic.key, reason: "x" });
    expect(again.isError).toBe(true);
    expect(again.text).toContain("no breakdown to decide");
  });
});

describe("epic breakdown questions through the real services (AI-481)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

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
  const asking = {
    ...proposal,
    questions: [decision("Sync to Strava?", true), decision("Show pace?", false)],
  };
  const planEpicRuns = async (t: Awaited<ReturnType<typeof setup>>["t"], projectId: string) =>
    (await t.runs.listActive(projectId)).filter((r) => r.step === "plan-epic");

  it("GivenADraftWithQuestions_WhenAndyAnswersTheLastRequiredOneOverMcp_ThenTheRedraftStarts", async () => {
    const { t, mcp, rest, project, epic } = await setup();
    expect((await rest("", asking)).status).toBe(201);
    const [required, optional] = await t.tracker.listQuestions({ ticketId: epic.id });

    expect(
      (await mcp("answer_question", { questionId: optional!.id, answer: "Yes" })).isError,
    ).toBe(false);
    expect(await planEpicRuns(t, project.id)).toEqual([]);

    expect(
      (await mcp("answer_question", { questionId: required!.id, answer: "Yes" })).isError,
    ).toBe(false);
    const [run] = await planEpicRuns(t, project.id);
    expect(run).toMatchObject({ ticketId: epic.id, status: "queued" });
    // AI-559: every answer on the epic, oldest answer first.
    expect(run!.prompt).toContain('{"question":"Sync to Strava?","answer":"Yes"}]');
  });

  it("GivenTheDialIsFull_WhenTheLastRequiredQuestionIsAnswered_ThenTheAnswerStandsAndTheRefusalIsLogged", async () => {
    const { t, mcp, rest, project, epic } = await setup();
    await t.tracker.updateProject(project.id, { runsAtOnce: 1 });
    await t.runs.create({
      projectId: project.id,
      ticketId: "other",
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "sonnet" },
      tier: "fast",
      deadline: null,
      prompt: "x",
      maxTurns: 1,
    });
    expect((await rest("", asking)).status).toBe(201);
    const [required] = await t.tracker.listQuestions({ ticketId: epic.id });

    const answered = await mcp("answer_question", { questionId: required!.id, answer: "Yes" });
    expect(answered.isError).toBe(false);
    expect((await t.tracker.getQuestion(required!.id))?.status).toBe("answered");
    expect(await planEpicRuns(t, project.id)).toEqual([]);
    expect(
      vi
        .mocked(console.log)
        .mock.calls.some((c) => String(c[0]).includes("epic breakdown redraft not started")),
    ).toBe(true);

    // With a free slot, start_epic_breakdown redrafts the waiting draft by hand.
    await t.tracker.updateProject(project.id, { runsAtOnce: 4 });
    expect((await mcp("start_epic_breakdown", { ticket: epic.key })).isError).toBe(false);
    expect(await planEpicRuns(t, project.id)).toHaveLength(1);
  });

  it("GivenQuestionsNamingTickets_WhenListNeedsMeIsRead_ThenEachCarriesTheDraftedTicketsItChanges", async () => {
    // AI-526: the web shows each question on its drafted tickets; MCP returns the same links.
    const { mcp, rest } = await setup();
    const naming = {
      ...proposal,
      questions: [
        decision("Sync to Strava (ticket 1 Log a run)?", true),
        decision("Show pace (tickets 1 Log a run and 2 List runs)?", false),
        decision("Which units?", false),
      ],
    };
    expect((await rest("", naming)).status).toBe(201);

    const inbox = await mcp("list_needs_me");

    const [waiting] = inbox.data.epicBreakdowns;
    const log = { number: 1, title: "Log a run" };
    const list = { number: 2, title: "List runs" };
    expect(waiting.questionTickets.map((q: { tickets: unknown }) => q.tickets)).toEqual([
      [log],
      [log, list],
      [],
    ]);
    expect(
      waiting.questions.map((q: { changesDraftedTickets?: unknown }) => q.changesDraftedTickets),
    ).toEqual([[log], [log, list], []]);
  });

  it("GivenAWaitingDraftWithQuestions_WhenListNeedsMeIsRead_ThenTheEpicIsReportedOnceWithBoth", async () => {
    // AI-535: one row per epic, as the inbox shows it: the breakdown carries the epic's questions.
    const { mcp, rest, epic } = await setup();
    expect((await rest("", asking)).status).toBe(201);

    const inbox = await mcp("list_needs_me");

    const [waiting] = inbox.data.epicBreakdowns;
    expect(waiting.epicKey).toBe(epic.key);
    expect(waiting.questions.length).toBe(asking.questions.length);
    expect(
      inbox.data.cards.filter(
        (c: { ticket: { key: string } | null }) => c.ticket?.key === epic.key,
      ),
    ).toEqual([]);
    expect(inbox.data.counts).toMatchObject({ total: 1, tickets: 0, decisions: 1 });
  });

  it("GivenARequiredQuestionOpen_WhenStartEpicBreakdownIsCalled_ThenRefusedWithTheReason", async () => {
    const { mcp, rest, epic } = await setup();
    expect((await rest("", asking)).status).toBe(201);
    const res = await mcp("start_epic_breakdown", { ticket: epic.key });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("answer its required questions");
  });

  describe("a queued approval (AI-894)", () => {
    const finish = (
      t: Awaited<ReturnType<typeof setup>>["t"],
      projectId: string,
      epicId: string,
      token: string | null,
    ) => t.call(`/projects/${projectId}/epics/${epicId}/approve-finish`, { method: "POST" }, token);

    it("GivenAQueue_WhenAndyApprovesOverRest_Then202AndTheCallbackCreatesTheTicketsOnce", async () => {
      const queue = new InMemoryWatchdogQueue();
      const { t, rest, project, epic, children } = await setup({ queue });
      await rest("", proposal);

      const approved = await rest("/decision", { decision: "approved" });

      expect(approved.status).toBe(202);
      expect(approved.json).toMatchObject({ queued: true, tickets: [], epics: [] });
      expect(approved.json.breakdown).toMatchObject({ status: "approving" });
      expect(await children()).toEqual([]);
      const [check] = queue.takeDue(new Date(Date.now() + 60_000));
      expect(check).toMatchObject({
        kind: "breakdown_approve",
        projectId: project.id,
        epicId: epic.id,
      });

      // Only the queue's invoker can finish it.
      expect((await finish(t, project.id, epic.id, null)).status).toBe(401);
      expect((await finish(t, project.id, epic.id, "andy")).status).toBe(401);
      expect(await children()).toEqual([]);

      const first = await finish(t, project.id, epic.id, "invoker");
      expect(first.status).toBe(200);
      expect(await first.json()).toEqual({ outcome: "approved" });
      const again = await finish(t, project.id, epic.id, "invoker");
      expect(await again.json()).toEqual({ outcome: "not_queued" });
      expect((await children()).map((c) => c.title)).toEqual(["Log a run", "List runs"]);
      expect((await rest("")).json.breakdown).toMatchObject({ status: "approved" });
    });

    it("GivenAQueue_WhenApprovedOverMcp_ThenItReturnsTheSameQueuedState", async () => {
      const { mcp, epic, children } = await setup({ queue: new InMemoryWatchdogQueue() });
      await mcp("submit_epic_breakdown", { ticket: epic.key, breakdown: proposal });

      const approved = await mcp("approve_epic_breakdown", { ticket: epic.key });

      expect(approved.isError).toBe(false);
      expect(approved.data).toMatchObject({ queued: true, tickets: [], epics: [] });
      expect(approved.data.breakdown).toMatchObject({ status: "approving" });
      expect(await children()).toEqual([]);
      // While it runs it still waits in Needs-you, and a second approval is refused.
      expect((await mcp("list_needs_me")).data.epicBreakdowns).toHaveLength(1);
      const second = await mcp("approve_epic_breakdown", { ticket: epic.key });
      expect(second.isError).toBe(true);
      expect(second.text).toContain("is running");
    });
  });
});
