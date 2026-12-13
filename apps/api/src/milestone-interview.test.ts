import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  MilestoneInterviewStreamEvent,
} from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { runsChatTurn } from "./mcp/endpoint";
import { mcpCaller } from "./mcp/test-client";
import { MilestoneInterviewService } from "./milestone-interview-service";

/** AI-434: the milestone interview end to end in-process: fake model, ledger, routing, code host. */

const story = (title: string, blockedBy: number[] = []) => ({
  title,
  type: "feature",
  size: "S",
  sizeReason: "One query and its test.",
  body: "Sum distance and time per week.",
  acceptanceCriteria: ["WHEN a week ends the system shall store its totals"],
  touches: [],
  blockedBy,
});
const question = (q: string, required = true) => ({
  question: q,
  required,
  context: "The email goes out once a week.",
  options: [
    { label: "Monday", consequence: "Start of the week." },
    { label: "Friday", consequence: "End of the week." },
  ],
  recommendation: { answer: "Monday", reason: "Plans the week." },
});
const proposal = (title: string, questions: unknown[] = [question("Which day?")]) => ({
  summary: "One epic so far.",
  spec: "## Goal\n\nWeekly totals.",
  questions,
  epics: [
    {
      title,
      outcome: "Andy gets Monday's totals without opening the app.",
      body: "Runners forget to look.",
      acceptanceCriteria: ["WHEN it is Monday 07:00 the system shall email last week's totals"],
      stories: [story("Totals query"), story("Email template", [0])],
    },
  ],
});
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};

async function setup(opts: { on?: boolean; key?: boolean; brief?: boolean } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const routing = new InMemoryRoutingConfigStore();
  const model = new InMemoryChatModel(
    { chunks: ["Two things ", "to settle."], usage, toolInput: proposal("Weekly email") },
    opts.key ?? true,
  );
  if (opts.on ?? true) {
    await routing.put(
      {
        ...DEFAULT_ROUTING,
        providers: {
          ...DEFAULT_ROUTING.providers,
          "claude-api": { ...DEFAULT_ROUTING.providers["claude-api"], enabled: true },
        },
      },
      null,
    );
  }
  const t = githubApp(
    {},
    {
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
      spendLedger: new InMemorySpendLedger(),
      chatModel: model,
      routing,
      milestones: new InMemoryMilestoneStore(),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  // Not project AI: its Claude API provider is always on (AI-435), and these tests turn it off.
  await t.tracker.createProject({ name: "Web", key: "WEB", repos: [REPO] });
  if (opts.brief ?? true) t.host.files.set(BRIEF_PATH, "# Project brief\n\nGoals: log runs.");
  const milestone = async (name: string, status: "approved" | "not_reviewed" = "approved") => {
    const made = await json(
      await t.call("/api/projects/web/milestones", {
        method: "POST",
        body: JSON.stringify({ name, outcome: `${name} is live.` }),
      }),
    );
    if (status === "approved") {
      await t.call(`/api/projects/web/milestones/${made.id}`, {
        method: "PATCH",
        body: JSON.stringify({ status: "approved" }),
      });
    }
    return made.id as string;
  };
  const m1 = await milestone("Summaries");
  const path = (id: string) => `/api/projects/web/milestones/${id}/interview`;
  const send = (message: string, id = m1) =>
    t.call(path(id), { method: "POST", body: JSON.stringify({ message }) });
  const view = async (id = m1) => json(await t.call(path(id)));
  const clear = (id = m1) => t.call(path(id), { method: "DELETE" });
  return { ...t, model, grants, send, view, clear, milestone, m1, path };
}

/** A response's JSON body, read loosely for assertions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
const json = async (res: Response): Promise<any> => res.json();

/** The `data` of each server-sent event, checked against the stream schema. */
async function events(res: Response) {
  const body = await res.text();
  return body
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => MilestoneInterviewStreamEvent.parse(JSON.parse(l.slice(6))));
}

describe("milestone interview", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAnApprovedMilestone_WhenAndyStarts_ThenTheReplyStreamsAndTheProposalIsADraftOnly", async () => {
    const s = await setup();
    await s.milestone("Sharing");
    const epic = await json(
      await s.call("/api/projects/web/tickets", {
        method: "POST",
        body: JSON.stringify({ title: "Existing epic", type: "epic" }),
      }),
    );
    const attached = await s.call(`/api/projects/web/tickets/${epic.id}/milestone`, {
      method: "PUT",
      body: JSON.stringify({ milestoneId: s.m1 }),
    });
    expect(attached.status).toBe(200);
    const res = await s.send("Start the interview.");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const all = await events(res);
    expect(all.slice(0, 2)).toEqual([
      { type: "text", text: "Two things " },
      { type: "text", text: "to settle." },
    ]);
    expect(all.at(-1)).toMatchObject({
      type: "result",
      result: {
        kind: "done",
        reply: "Two things to settle.",
        draftProblem: null,
        draft: { proposal: { questions: [{ question: "Which day?", required: true }] } },
      },
    });
    // The context goes as data; nothing is fetchable; the breakdown tool goes with the turn.
    const sent = s.model.calls[0]!;
    expect(sent).toMatchObject({ fetchHosts: [], outputTool: { name: "propose_breakdown" } });
    const first = sent.messages[0]!.content;
    expect(first).toContain("<brief>\n# Project brief");
    expect(first).toContain('<milestone>\n{"name":"Summaries","outcome":"Summaries is live."');
    expect(first).toContain('<other-milestones>\n[{"name":"Sharing"');
    expect(first).toContain('<existing-epics>\n[{"title":"Existing epic"');
    expect(first).toContain("<current-proposal>\nnone yet");
    expect(first.endsWith("Andy:\nStart the interview.")).toBe(true);

    const view = await s.view();
    expect(view).toMatchObject({
      status: { on: true },
      busyWith: null,
      chat: { messages: [{ role: "user" }, { role: "assistant", text: "Two things to settle." }] },
      draft: { proposal: { epics: [{ title: "Weekly email", stories: [{}, {}] }] } },
    });
    expect(view.chat.spentMicroUsd).toBeGreaterThan(0);
    const run = await s.runs.get(view.chat.messages[1].runId);
    expect(run).toMatchObject({ step: "milestone-chat", ticketId: null });
    // Nothing is created from the draft: only the epic that was there.
    expect(await s.tracker.listTickets("web")).toHaveLength(1);
  });

  it("GivenASecondRound_ThenTheCurrentProposalGoesWithTheNewestMessageOnly", async () => {
    const s = await setup();
    await events(await s.send("Start the interview."));
    s.model.answer = { chunks: ["Settled."], usage, toolInput: proposal("Weekly digest", []) };
    const all = await events(await s.send("1. Which day?\nAnswer: Monday"));
    expect(all.at(-1)).toMatchObject({
      result: { draft: { proposal: { questions: [], epics: [{ title: "Weekly digest" }] } } },
    });
    const sent = s.model.calls[1]!;
    expect(sent.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sent.messages[0]!.content).toBe("Start the interview.");
    expect(sent.messages[2]!.content).toContain("Weekly email");
  });

  it("GivenNoProposalOrABadOne_WhenATurnEnds_ThenTheReplyIsStoredAndTheDraftKeptWithWhy", async () => {
    const s = await setup();
    await events(await s.send("Start the interview."));
    s.model.answer = { chunks: ["Thinking."], usage };
    expect((await events(await s.send("more"))).at(-1)).toMatchObject({
      result: {
        reply: "Thinking.",
        draftProblem: expect.stringMatching(/no proposal/),
        draft: { proposal: { epics: [{ title: "Weekly email" }] } },
      },
    });
    const bad = { ...proposal("Bad"), epics: [{ ...proposal("Bad").epics[0], stories: [] }] };
    s.model.answer = { chunks: ["Here."], usage, toolInput: bad };
    expect((await events(await s.send("again"))).at(-1)).toMatchObject({
      result: {
        draftProblem: expect.stringMatching(/failed its check \(epics\.0\.stories\)/),
        draft: { proposal: { epics: [{ title: "Weekly email" }] } },
      },
    });
    s.model.answer = { chunks: [], usage, toolInput: proposal("Only") };
    expect((await events(await s.send("once more"))).at(-1)).toMatchObject({
      result: { reply: "I updated the proposal." },
    });
  });

  it("GivenAnInterviewUnderWay_WhenAndyOpensAnotherMilestones_ThenItIsBusyAndASendIs409", async () => {
    const s = await setup();
    const m2 = await s.milestone("Sharing");
    await events(await s.send("Start the interview."));
    expect(await s.view(m2)).toMatchObject({
      chat: null,
      draft: null,
      busyWith: { milestoneId: s.m1, name: "Summaries" },
    });
    const res = await s.send("Start the interview.", m2);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/interview for Summaries is under way/);
    // Starting over from the other milestone's page leaves this one alone.
    expect((await s.clear(m2)).status).toBe(204);
    expect((await s.view()).chat).not.toBeNull();
    expect((await s.clear()).status).toBe(204);
    expect((await s.view(m2)).busyWith).toBeNull();
    const next = await s.send("Start the interview.", m2);
    expect(next.status).toBe(200);
    await events(next);
    expect(s.model.calls).toHaveLength(2);
  });

  it("GivenAMilestoneNotApprovedOrUnknown_WhenAndySends_Then409Or404AndNoCall", async () => {
    const s = await setup();
    const draft = await s.milestone("Later", "not_reviewed");
    const res = await s.send("Start the interview.", draft);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/approve it first/);
    expect((await s.send("Start the interview.", "nope")).status).toBe(404);
    expect((await s.call(s.path("nope"))).status).toBe(404);
    expect(s.model.calls).toHaveLength(0);
  });

  it("GivenNoBriefOnTheDefaultBranch_WhenAndySends_ThenFailedWithWhyAndNoCall", async () => {
    const s = await setup({ brief: false });
    const all = await events(await s.send("Start the interview."));
    expect(all.at(-1)).toMatchObject({ result: { kind: "failed", reason: /merge its PR first/ } });
    expect(s.model.calls).toHaveLength(0);
    expect((await s.view()).chat).toBeNull();
  });

  it.each([
    [{ on: false }, /provider is off/],
    [{ key: false }, /key is not set/],
  ])("GivenChatOff%j_WhenAndySends_ThenOffWithWhyAndNothingStored", async (opts, why) => {
    const s = await setup(opts);
    expect((await s.view()).status).toMatchObject({
      on: false,
      reason: expect.stringMatching(why),
    });
    const all = await events(await s.send("Start the interview."));
    expect(all.at(-1)).toMatchObject({ result: { kind: "on" in opts ? "off" : "failed" } });
    const view = await s.view();
    expect(view.chat).toBeNull();
    expect(view.draft).toBeNull();
  });

  it("GivenAFailedTurn_ThenOnlyItsSpendIsStored_AndStartOverClearsIt", async () => {
    const s = await setup();
    s.model.answer = { status: 529 };
    expect((await events(await s.send("Start the interview."))).at(-1)).toMatchObject({
      result: { kind: "failed", reason: /529/ },
    });
    const first = (await s.view()).chat;
    expect(first.messages).toEqual([]);
    expect(first.spentMicroUsd).toBeGreaterThan(0);
    expect((await s.clear()).status).toBe(204);
    expect((await s.view()).chat).toBeNull();
  });

  it.each(["first", "later"])(
    "GivenA%sTurnInFlight_WhenAndyStartsOver_ThenTheLateReplyIsDropped",
    async (which) => {
      const s = await setup();
      if (which === "later") await events(await s.send("Start the interview."));
      const answer = s.model.turn.bind(s.model);
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      vi.spyOn(s.model, "turn").mockImplementation(async (request, onEvent) => {
        await held;
        return answer(request, onEvent);
      });
      const sending = Promise.resolve(s.send("more")).then(events);
      await vi.waitFor(() => expect(s.model.turn).toHaveBeenCalled());
      expect((await s.clear()).status).toBe(204);
      release();
      expect((await sending).at(-1)).toMatchObject({
        result: { kind: "failed", reason: /started over/ },
      });
      const view = await s.view();
      expect(view.chat).toBeNull();
      expect(view.draft).toBeNull();
    },
  );

  it("GivenAStranger_WhenTheyReadSendOrClear_Then403", async () => {
    const s = await setup();
    await events(await s.send("Start the interview."));
    const path = s.path(s.m1);
    expect((await s.call(path, {}, "stranger")).status).toBe(403);
    const body = JSON.stringify({ message: "hi" });
    expect((await s.call(path, { method: "POST", body }, "stranger")).status).toBe(403);
    expect((await s.call(path, { method: "DELETE" }, "stranger")).status).toBe(403);
    expect(s.model.calls).toHaveLength(1);
    expect((await s.view()).draft).not.toBeNull();
  });

  describe("questions (AI-485)", () => {
    async function asked() {
      const s = await setup();
      s.model.answer = {
        chunks: ["Two decisions."],
        usage,
        toolInput: proposal("Weekly email", [
          question("Which day?"),
          question("Which time?", false),
        ]),
      };
      await events(await s.send("Start the interview."));
      const runId = (await s.view()).draft.runId as string;
      const answer = (q: number, a: string, user?: string) =>
        s.call(
          `${s.path(s.m1)}/answers`,
          { method: "POST", body: JSON.stringify({ runId, question: q, answer: a }) },
          user,
        );
      const waiting = async () => json(await s.call("/api/milestone-interviews/waiting"));
      return { ...s, runId, answer, waiting };
    }

    it("GivenADraftAsks_WhenAndyAnswersTheOptionalThenTheRequiredOne_ThenOnlyTheLastRedraftsWithBoth", async () => {
      const s = await asked();
      expect(await s.waiting()).toEqual([
        {
          projectId: "web",
          projectKey: "WEB",
          milestoneId: s.m1,
          milestoneName: "Summaries",
          open: 2,
          requiredOpen: 1,
          draftedAt: expect.any(String),
          epics: 1,
          answered: 0,
        },
      ]);
      const first = await json(await s.answer(1, "Noon"));
      expect(first).toMatchObject({
        redraft: null,
        due: false,
        draft: { answers: [{ answer: "Noon" }] },
      });
      expect(s.model.calls).toHaveLength(1);
      expect(await s.waiting()).toMatchObject([{ open: 1, requiredOpen: 1, answered: 1 }]);

      s.model.answer = { chunks: ["Done."], usage, toolInput: proposal("Weekly digest", []) };
      const last = await json(await s.answer(0, "Friday"));
      expect(last).toMatchObject({
        redraft: { kind: "done", reply: "Done." },
        due: true,
        draft: { answers: [], proposal: { questions: [], epics: [{ title: "Weekly digest" }] } },
      });
      const sent = s.model.calls[1]!.messages.at(-1)!.content;
      expect(sent).toContain("1. Which day?\nAnswer: Friday");
      expect(sent).toContain("2. Which time?\nAnswer: Noon");
      expect(sent.endsWith("Redraft with these answers.")).toBe(true);
      // The conversation shows what was sent; only the accept waits on Andy now (AI-546).
      expect((await s.view()).chat.messages[2].text).toContain("Answer: Friday");
      expect(await s.waiting()).toMatchObject([{ open: 0, requiredOpen: 0 }]);
    });

    it("GivenTheWebAsksForNoRedraft_WhenTheLastRequiredOneIsAnswered_ThenItSaysDue_AndNothingRuns", async () => {
      // AI-863: the web streams the redraft as a turn of its own instead of waiting on this call.
      const s = await asked();
      const quiet = (q: number, a: string) =>
        s.call(`${s.path(s.m1)}/answers`, {
          method: "POST",
          body: JSON.stringify({ runId: s.runId, question: q, answer: a, redraft: false }),
        });
      expect(await json(await quiet(1, "Noon"))).toMatchObject({ redraft: null, due: false });
      const last = await json(await quiet(0, "Friday"));
      expect(last).toMatchObject({ redraft: null, due: true, draft: { answers: [{}, {}] } });
      expect(s.model.calls).toHaveLength(1);
      // The redraft the web then sends carries both answers.
      await events(await s.send("Redraft with these answers."));
      const sent = s.model.calls[1]!.messages.at(-1)!.content;
      expect(sent).toContain("Answer: Friday");
      expect(sent).toContain("Answer: Noon");
    });

    it("GivenAnswersStored_WhenAndySendsANote_ThenTheAnswersGoWithIt", async () => {
      const s = await asked();
      await s.answer(1, "Noon");
      await events(await s.send("Also weekends."));
      const sent = s.model.calls[1]!.messages.at(-1)!.content;
      expect(sent).toContain("Answer: Noon");
      expect(sent).toContain("- Which day? (Monday)");
      expect(sent.endsWith("Also weekends.")).toBe(true);
    });

    it("GivenAStaleDraftABadIndexOrAStranger_ThenTheAnswerIsRefused", async () => {
      const s = await asked();
      const stale = await s.call(`${s.path(s.m1)}/answers`, {
        method: "POST",
        body: JSON.stringify({ runId: "old", question: 0, answer: "x" }),
      });
      expect(stale.status).toBe(409);
      expect((await s.answer(5, "x")).status).toBe(409);
      expect((await s.answer(0, " ")).status).toBe(400);
      expect((await s.answer(0, "x", "stranger")).status).toBe(403);
      expect((await s.call("/api/milestone-interviews/waiting", {}, "stranger")).status).toBe(403);
      expect((await s.view()).draft.answers).toEqual([]);
    });

    it("GivenAnActorNotTheOwner_ThenTheWaitingListIsEmpty_AndNothingIsRead", async () => {
      // Every inbox and status read calls it, so anyone else gets [] rather than an error.
      const unread = {
        listProjects: () => Promise.reject(new Error("read")),
      } as unknown as ConstructorParameters<typeof MilestoneInterviewService>[0];
      const none = {} as never;
      const service = new MilestoneInterviewService(unread, none, none, none, none, null);
      expect(await service.waiting("agent:r1")).toEqual([]);
    });

    it("GivenMcp_WhenAndyAnswers_ThenTheSameStepAsTheWeb_AndTheInboxListsIt", async () => {
      const s = await asked();
      const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
      const needs = await call("list_needs_me", {});
      expect(needs.data.milestoneInterviews).toMatchObject([{ milestoneId: s.m1, open: 2 }]);
      expect(needs.data.counts.decisions).toBe(1);
      const args = { project: "web", milestone: s.m1 };
      const one = await call("milestone_interview_answer", {
        ...args,
        question: 2,
        answer: "Noon",
      });
      expect(one.data).toMatchObject({
        redraft: null,
        draft: { answers: [{ answeredVia: "mcp" }] },
      });
      const two = await call("milestone_interview_answer", {
        ...args,
        question: 1,
        answer: "Friday",
        draft: "old",
      });
      expect(two.isError).toBe(true);
      const three = await call("milestone_interview_answer", {
        ...args,
        question: 1,
        answer: "Friday",
      });
      expect(three.data).toMatchObject({ redraft: { kind: "done" } });
      const rpc = {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "milestone_interview_answer", arguments: args },
      };
      expect(runsChatTurn(rpc)).toBe(true);
    });
  });

  it("GivenAnEmptyOrLongMessageOrAnUnknownField_WhenSent_Then400", async () => {
    const s = await setup();
    expect((await s.send(" ")).status).toBe(400);
    expect((await s.send("x".repeat(4_001))).status).toBe(400);
    const res = await s.call(s.path(s.m1), {
      method: "POST",
      body: JSON.stringify({ message: "hi", proposal: {} }),
    });
    expect(res.status).toBe(400);
  });

  it("GivenMcp_WhenMilestoneInterviewSendsReadsAndResets_ThenTheSameConversationAsTheWeb", async () => {
    const s = await setup();
    await events(await s.send("Start the interview."));
    const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
    const args = { project: "web", milestone: s.m1 };
    const turn = await call("milestone_interview", { ...args, message: "Monday" });
    expect(turn.isError).toBe(false);
    expect(turn.data).toMatchObject({ kind: "done", draft: { proposal: { epics: [{}] } } });
    const read = await call("milestone_interview", { project: "WEB", milestone: s.m1 });
    expect(read.data).toEqual(await s.view());
    expect(read.data.chat.messages).toHaveLength(4);
    expect((await call("milestone_interview_reset", args)).data).toEqual({ cleared: true });
    expect((await s.view()).chat).toBeNull();
    const rpc = (name: string, a: object) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: a },
    });
    expect(runsChatTurn(rpc("milestone_interview", { ...args, message: "hi" }))).toBe(true);
    expect(runsChatTurn(rpc("milestone_interview", args))).toBe(false);
    expect(runsChatTurn(rpc("milestone_interview_reset", { ...args, message: "hi" }))).toBe(false);
  });

  it("GivenADraft_WhenAndyAccepts_ThenItsEpicsAndStoriesExistOnTheMilestone_AndTheInterviewIsGone", async () => {
    const s = await setup();
    await events(await s.send("Start the interview."));
    const accept = () => s.call(`${s.path(s.m1)}/accept`, { method: "POST" });
    expect((await s.call(`${s.path(s.m1)}/accept`, { method: "POST" }, "stranger")).status).toBe(
      403,
    );
    expect((await s.tracker.listTickets("web")).length).toBe(0);

    const res = await accept();
    expect(res.status).toBe(200);
    const made = await json(res);
    expect(made.epics).toHaveLength(1);
    expect(made.epics[0]).toMatchObject({ title: "Weekly email", key: "WEB-1" });
    expect(made.epics[0].stories.map((t: { title: string }) => t.title)).toEqual([
      "Totals query",
      "Email template",
    ]);
    const tickets = await s.tracker.listTickets("web");
    expect(tickets).toHaveLength(3);
    const epic = tickets.find((t) => t.type === "epic")!;
    expect(epic.milestoneId).toBe(s.m1);
    const template = tickets.find((t) => t.title === "Email template")!;
    expect(template).toMatchObject({ parentId: epic.id, size: "S", blockedBy: ["WEB-2"] });
    const milestones = await json(await s.call("/api/projects/web/milestones"));
    expect(JSON.stringify(milestones)).toContain("Weekly totals.");
    expect(await s.view()).toMatchObject({ chat: null, draft: null, accepting: null });
    // No model call, and a second accept finds nothing to create.
    expect(s.model.calls).toHaveLength(1);
    const again = await accept();
    expect(again.status).toBe(409);
    expect((await json(again)).error).toMatch(/no interview to accept/);
    expect(await s.tracker.listTickets("web")).toHaveLength(3);
  });

  it("GivenNoEpicsYetOrAMilestoneNoLongerApproved_WhenAndyAccepts_Then409WithWhyAndTheDraftKept", async () => {
    const s = await setup();
    s.model.answer = {
      chunks: ["First, "],
      usage,
      toolInput: { ...proposal("x"), epics: [] },
    };
    await events(await s.send("Start the interview."));
    const accept = () => s.call(`${s.path(s.m1)}/accept`, { method: "POST" });
    const none = await accept();
    expect(none.status).toBe(409);
    expect((await json(none)).error).toMatch(/no epics yet/);
    expect((await s.view()).draft).not.toBeNull();
    expect(await s.tracker.listTickets("web")).toHaveLength(0);
    expect((await s.call(`${s.path("nope")}/accept`, { method: "POST" })).status).toBe(404);
  });

  it("GivenAnAcceptStoppedPartWay_ThenTheViewSaysSo_SendsAreRefused_AndAcceptingAgainFinishes", async () => {
    const s = await setup();
    await events(await s.send("Start the interview."));
    const project = (await s.tracker.getProject("web"))!;
    const epic = await s.tracker.createTicket(
      "web",
      { type: "epic", title: "Weekly email", body: "Runners forget to look." },
      "user:andy",
    );
    await s.tracker.updateProject("web", {
      milestoneInterview: {
        ...project.milestoneInterview!,
        accept: {
          by: "user:andy",
          startedAt: "2026-01-01T00:00:00.000Z",
          leaseUntil: null,
          ticketIds: [epic.id],
        },
      },
    });
    expect((await s.view()).accepting).toEqual({ created: 1, total: 3, running: false });
    const refused = await s.send("One more thing");
    expect(refused.status).toBe(409);
    expect((await json(refused)).error).toMatch(/being accepted/);

    const res = await s.call(`${s.path(s.m1)}/accept`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await s.tracker.listTickets("web")).toHaveLength(3);
    expect((await s.view()).chat).toBeNull();
  });

  it("GivenMcp_WhenMilestoneInterviewAcceptIsCalled_ThenTheSameStepAsTheWeb", async () => {
    const s = await setup();
    await events(await s.send("Start the interview."));
    const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
    const args = { project: "WEB", milestone: s.m1 };
    expect((await call("milestone_interview", args)).data.accepting).toBeNull();
    // AI-453: the roadmap reports the milestone's next step, the same over MCP and the API.
    const step = { kind: "continue_interview", proposal: true, accepting: false };
    const roadmap = await call("roadmap", { project: "WEB" });
    expect(roadmap.data.milestones[0].nextStep).toEqual(step);
    const read = await json(await s.call("/api/projects/web/roadmap"));
    expect(read.milestones[0].nextStep).toEqual(step);
    const done = await call("milestone_interview_accept", args);
    expect(done.isError).toBe(false);
    expect(done.data.epics[0].stories).toHaveLength(2);
    expect(await s.tracker.listTickets("web")).toHaveLength(3);
    // Accepted, with epics now: the step offers the interview again, to refine it (AI-517).
    expect((await call("roadmap", { project: "WEB" })).data.milestones[0].nextStep).toEqual({
      kind: "refine_interview",
    });
    const again = await call("milestone_interview_accept", args);
    expect(again.isError).toBe(true);
    expect(await s.tracker.listTickets("web")).toHaveLength(3);
  });
});
