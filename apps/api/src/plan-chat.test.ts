import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  PlanChatStreamEvent,
} from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { runsChatTurn } from "./mcp/endpoint";
import { mcpCaller } from "./mcp/test-client";

/** AI-432: the plan chat end to end in-process: fake model, ledger, routing and code host. */

const milestone = (title: string) => ({
  title,
  goal: "Andy signs in and sees one run.",
  doneWhen: ["The dev URL loads"],
  slices: ["Sign-in", "Deploy"],
  case: { serves: "Andy", expectedReturn: "A page that loads.", cheapestTest: "Deploy hello." },
});
const plan = (...titles: string[]) => ({
  summary: "Skeleton first.",
  milestones: titles.map(milestone),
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
    {
      chunks: ["Two milestones, ", "skeleton first."],
      usage,
      toolInput: plan("Walking skeleton", "Log a run"),
    },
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
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  // Not project AI: its Claude API provider is always on (AI-435), and these tests turn it off.
  await t.tracker.createProject({ name: "AI", key: "WEB", repos: [REPO] });
  if (opts.brief ?? true) t.host.files.set(BRIEF_PATH, "# Project brief\n\nGoals: log runs.");
  const send = (message?: string) =>
    t.call("/api/projects/web/plan/chat", {
      method: "POST",
      body: JSON.stringify(message === undefined ? {} : { message }),
    });
  const view = async () => json(await t.call("/api/projects/web/plan/chat"));
  return { ...t, model, grants, send, view };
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
    .map((l) => PlanChatStreamEvent.parse(JSON.parse(l.slice(6))));
}

describe("plan chat", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenChatOnAndAMergedBrief_WhenAndyStarts_ThenTheReplyStreamsAndThePlanIsTheProposal", async () => {
    const s = await setup();
    const res = await s.send();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const all = await events(res);
    expect(all.slice(0, 2)).toEqual([
      { type: "text", text: "Two milestones, " },
      { type: "text", text: "skeleton first." },
    ]);
    expect(all.at(-1)).toMatchObject({
      type: "result",
      result: {
        kind: "done",
        reply: "Two milestones, skeleton first.",
        planProblem: null,
        plan: {
          status: "proposed",
          proposedBy: "user:andy",
          proposal: { milestones: [{ title: "Walking skeleton" }, { title: "Log a run" }] },
        },
      },
    });
    // The brief goes as data; nothing is fetchable; the plan tool goes with the turn.
    const sent = s.model.calls[0]!;
    expect(sent).toMatchObject({ fetchHosts: [], outputTool: { name: "propose_plan" } });
    expect(sent.messages[0]!.content).toContain("<brief>\n# Project brief");
    expect(sent.messages[0]!.content).toContain("Andy:\nPlan the milestones from the brief.");

    const view = await s.view();
    expect(view).toMatchObject({
      status: { on: true },
      chat: {
        messages: [
          { role: "user", text: "Plan the milestones from the brief." },
          { role: "assistant", text: "Two milestones, skeleton first." },
        ],
      },
      plan: { status: "proposed" },
    });
    expect(view.chat.spentMicroUsd).toBeGreaterThan(0);
    // The same proposal the plan routes and the inbox read; its run is a plan-chat run.
    expect((await json(await s.call("/api/projects/web/plan"))).plan).toEqual(view.plan);
    expect(await json(await s.call("/api/project-plans/waiting"))).toHaveLength(1);
    const run = await s.runs.get(view.chat.messages[1].runId);
    expect(run).toMatchObject({ step: "plan-chat", ticketId: null });
  });

  it("GivenASecondRound_WhenAndyAsksForAChange_ThenThePlanIsReplacedAndApprovable", async () => {
    const s = await setup();
    await events(await s.send());
    s.model.answer = { chunks: ["One now."], usage, toolInput: plan("Walking skeleton") };
    const all = await events(await s.send("Fold logging into the skeleton"));
    expect(all.at(-1)).toMatchObject({
      result: { kind: "done", plan: { proposal: { milestones: [{ title: "Walking skeleton" }] } } },
    });
    const sent = s.model.calls[1]!;
    expect(sent.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sent.messages[2]!.content).toContain("<current-plan>");
    expect(sent.messages[2]!.content).toContain("Log a run");
    // History carries no brief: it goes with the newest message only.
    expect(sent.messages[0]!.content).toBe("Plan the milestones from the brief.");

    const decided = await s.call("/api/projects/web/plan/decision", {
      method: "POST",
      body: JSON.stringify({ decision: "approved" }),
    });
    expect(decided.status).toBe(200);
    expect((await json(decided)).epics).toHaveLength(1);
    // Approved: the conversation is gone and another round is refused before any call.
    expect((await s.view()).chat).toBeNull();
    const again = await s.send("one more");
    expect(again.status).toBe(409);
    expect((await json(again)).error).toMatch(/approved already/);
    expect(s.model.calls).toHaveLength(2);
  });

  it("GivenAPlanWithQuestions_WhenAndyAnswersTheLastRequired_ThenAChatTurnRedraftsWithTheAnswers", async () => {
    const s = await setup();
    const question = (q: string, required: boolean) => ({
      question: q,
      required,
      context: "The brief doesn't say.",
      options: [
        { label: "Now", consequence: "In M1." },
        { label: "Later", consequence: "Last." },
      ],
      recommendation: { answer: "Later", reason: "Smaller first slice." },
    });
    s.model.answer = {
      chunks: ["Two milestones; two questions."],
      usage,
      toolInput: {
        ...plan("Walking skeleton", "Log a run"),
        questions: [question("Is billing in v1?", true), question("Phone first?", false)],
      },
    };
    await events(await s.send());
    const answer = async (question: number, text: string) =>
      s.call("/api/projects/web/plan/answers", {
        method: "POST",
        body: JSON.stringify({
          draftedAt: (await s.view()).plan.proposedAt,
          question,
          answer: text,
        }),
      });
    // An optional answer first: nothing redrafts; "Redraft with answers" waits on the required one.
    const optional = await json(await answer(1, "Yes"));
    expect(optional).toMatchObject({ redraft: null, plan: { answers: [{ question: 1 }] } });
    const early = await s.call("/api/projects/web/plan/redraft", { method: "POST" });
    expect(early.status).toBe(409);
    expect(s.model.calls).toHaveLength(1);

    s.model.answer = { chunks: ["Billing is in M1 now."], usage, toolInput: plan("Billing first") };
    const last = await answer(0, "Now");
    expect(last.status).toBe(200);
    expect(await json(last)).toMatchObject({
      redraft: { kind: "chat", plan: { proposal: { milestones: [{ title: "Billing first" }] } } },
      plan: { answers: [], proposal: { questions: [] } },
    });
    const sent = s.model.calls[1]!.messages.at(-1)!.content;
    expect(sent).toContain("<answers>");
    expect(sent).toContain('"question":"Is billing in v1?","answer":"Now"');
    expect(sent).toContain("Redraft the plan with every answer");
    // The redraft's plan asks nothing, so there is nothing left to answer.
    expect((await answer(0, "Later")).status).toBe(409);
  });

  it("GivenNoOrABadPlanHandedBack_WhenATurnEnds_ThenTheReplyIsStoredAndThePlanKept", async () => {
    const s = await setup();
    await events(await s.send());
    s.model.answer = { chunks: ["Just chatting."], usage, toolInput: { summary: "x" } };
    const all = await events(await s.send("hello"));
    expect(all.at(-1)).toMatchObject({
      result: {
        kind: "done",
        reply: "Just chatting.",
        planProblem: expect.stringMatching(/failed its check/),
        plan: { proposal: { milestones: [{}, {}] } },
      },
    });
    s.model.answer = { chunks: [], usage, toolInput: plan("Only") };
    expect((await events(await s.send("again"))).at(-1)).toMatchObject({
      result: { reply: "I updated the plan." },
    });
  });

  it("GivenNoBriefOnTheDefaultBranch_WhenAndyStarts_ThenFailedWithWhyAndNoCall", async () => {
    const s = await setup({ brief: false });
    const all = await events(await s.send());
    expect(all.at(-1)).toMatchObject({
      result: { kind: "failed", reason: /merge its PR first/ },
    });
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
    const all = await events(await s.send());
    expect(all.at(-1)).toMatchObject({ result: { kind: "on" in opts ? "off" : "failed" } });
    const view = await s.view();
    expect(view.chat).toBeNull();
    expect(view.plan).toBeNull();
  });

  it("GivenAFailedTurn_ThenOnlyItsSpendIsStored_AndAnUnbilledOneStoresNothing", async () => {
    const s = await setup();
    s.model.answer = { status: 529 };
    expect((await events(await s.send())).at(-1)).toMatchObject({
      result: { kind: "failed", reason: /529/ },
    });
    const first = (await s.view()).chat;
    expect(first.messages).toEqual([]);
    expect(first.spentMicroUsd).toBeGreaterThan(0);
    await s.call("/api/projects/web/plan/chat", { method: "DELETE" });
    s.model.answer = { status: 401 };
    expect((await events(await s.send())).at(-1)).toMatchObject({ result: { kind: "failed" } });
    expect((await s.view()).chat).toBeNull();
  });

  it.each(["start over", "a decision"])(
    "GivenATurnInFlight_WhenAndyDoes%s_ThenTheLateReplyIsDropped",
    async (how) => {
      const s = await setup();
      await events(await s.send());
      const answer = s.model.turn.bind(s.model);
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      vi.spyOn(s.model, "turn").mockImplementation(async (request, onEvent) => {
        await held;
        return answer(request, onEvent);
      });
      s.model.answer = { chunks: ["Late."], usage, toolInput: plan("Late plan") };
      const sending = Promise.resolve(s.send("more")).then(events);
      await vi.waitFor(() => expect(s.model.turn).toHaveBeenCalled());
      if (how === "start over") {
        expect((await s.call("/api/projects/web/plan/chat", { method: "DELETE" })).status).toBe(
          204,
        );
      } else {
        const rejected = await s.call("/api/projects/web/plan/decision", {
          method: "POST",
          body: JSON.stringify({ decision: "rejected", reason: "Too big" }),
        });
        expect(rejected.status).toBe(200);
      }
      release();
      expect((await sending).at(-1)).toMatchObject({
        result: { kind: "failed", reason: /started over or the plan was decided/ },
      });
      const view = await s.view();
      expect(view.chat).toBeNull();
      expect(view.plan.proposal.milestones[0].title).toBe("Walking skeleton");
    },
  );

  it("GivenAStranger_WhenTheyReadOrSend_Then403", async () => {
    const s = await setup();
    expect((await s.call("/api/projects/web/plan/chat", {}, "stranger")).status).toBe(403);
    const sent = await s.call(
      "/api/projects/web/plan/chat",
      { method: "POST", body: "{}" },
      "stranger",
    );
    expect(sent.status).toBe(403);
    expect(s.model.calls).toHaveLength(0);
  });

  it("GivenAnUnknownFieldOrALongMessage_WhenSent_Then400", async () => {
    const s = await setup();
    expect((await s.send("x".repeat(8_001))).status).toBe(400);
    const res = await s.call("/api/projects/web/plan/chat", {
      method: "POST",
      body: JSON.stringify({ message: "hi", plan: {} }),
    });
    expect(res.status).toBe(400);
  });

  it("GivenMcp_WhenPlanChatSendsAndReads_ThenTheSameConversationAsTheWeb", async () => {
    const s = await setup();
    await events(await s.send());
    const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
    const turn = await call("plan_chat", { project: "web", message: "Keep it to two" });
    expect(turn.isError).toBe(false);
    expect(turn.data).toMatchObject({ kind: "done", plan: { status: "proposed" } });
    const read = await call("plan_chat", { project: "WEB" });
    expect(read.data).toEqual(await s.view());
    expect(read.data.chat.messages).toHaveLength(4);
    expect((await call("plan_chat_reset", { project: "web" })).data).toEqual({ cleared: true });
    const after = await call("plan_chat", { project: "web" });
    expect(after.data.chat).toBeNull();
    expect(after.data.plan).not.toBeNull();
    const rpc = (name: string, args: object) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(runsChatTurn(rpc("plan_chat", { project: "web", message: "hi" }))).toBe(true);
    expect(runsChatTurn(rpc("plan_chat", { project: "web" }))).toBe(false);
    expect(runsChatTurn(rpc("plan_chat_reset", { project: "web", message: "hi" }))).toBe(false);
  });
});
