import {
  DEFAULT_ROUTING,
  IdeateChatStreamEvent,
  InMemoryChatModel,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
} from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { runsChatTurn } from "./mcp/endpoint";
import { mcpCaller } from "./mcp/test-client";

/** AI-433: the ideate chat end to end in-process: fake model, ledger, routing and code host. */

const proposal = (title: string, path = "specs/weekly-summary.md") => ({
  summary: "Weekly totals by email.",
  epic: {
    title,
    outcome: "Andy gets Monday's totals without opening the app.",
    body: "Runners forget to look.",
    acceptanceCriteria: ["WHEN it is Monday 07:00 the system shall email last week's totals"],
    slices: [{ title: "Totals query", summary: "Sum the week." }],
  },
  spec: { path, markdown: "## Problem\n\nRunners forget to look." },
});
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const CHAT = "/api/projects/web/ideate/chat";

async function setup(opts: { on?: boolean; key?: boolean; brief?: boolean } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const routing = new InMemoryRoutingConfigStore();
  const model = new InMemoryChatModel(
    { chunks: ["An epic for ", "a weekly email."], usage, toolInput: proposal("Weekly email") },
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
  await t.tracker.createProject({ name: "Web", key: "WEB", repos: [REPO] });
  if (opts.brief ?? true) t.host.files.set(BRIEF_PATH, "# Project brief\n\nGoals: log runs.");
  const send = (message: string) =>
    t.call(CHAT, { method: "POST", body: JSON.stringify({ message }) });
  const view = async () => json(await t.call(CHAT));
  const record = () => t.call(`${CHAT}/record`, { method: "POST" });
  return { ...t, model, grants, send, view, record };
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
    .map((l) => IdeateChatStreamEvent.parse(JSON.parse(l.slice(6))));
}

describe("ideate chat", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenChatOnAndAMergedBrief_WhenAndySendsAnIdea_ThenTheReplyStreamsAndTheProposalIsADraftOnly", async () => {
    const s = await setup();
    const res = await s.send("A weekly summary email");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const all = await events(res);
    expect(all.slice(0, 2)).toEqual([
      { type: "text", text: "An epic for " },
      { type: "text", text: "a weekly email." },
    ]);
    expect(all.at(-1)).toMatchObject({
      type: "result",
      result: {
        kind: "done",
        reply: "An epic for a weekly email.",
        draftProblem: null,
        draft: { idea: "A weekly summary email", proposal: { epic: { title: "Weekly email" } } },
      },
    });
    // The brief goes as data; nothing is fetchable; the epic tool goes with the turn.
    const sent = s.model.calls[0]!;
    expect(sent).toMatchObject({ fetchHosts: [], outputTool: { name: "propose_epic" } });
    expect(sent.messages[0]!.content).toContain("<brief>\n# Project brief");
    expect(sent.messages[0]!.content).toContain("<current-proposal>\nnone yet");
    expect(sent.messages[0]!.content).toContain("Andy:\nA weekly summary email");

    const view = await s.view();
    expect(view).toMatchObject({
      status: { on: true },
      chat: {
        messages: [
          { role: "user", text: "A weekly summary email" },
          { role: "assistant", text: "An epic for a weekly email." },
        ],
      },
      draft: { proposal: { spec: { path: "specs/weekly-summary.md" } } },
    });
    expect(view.chat.spentMicroUsd).toBeGreaterThan(0);
    const run = await s.runs.get(view.chat.messages[1].runId);
    expect(run).toMatchObject({ step: "ideate-chat", ticketId: null });
    // Nothing exists before Andy records.
    expect(await s.tracker.listTickets("web")).toEqual([]);
    expect(s.host.proposals).toEqual([]);
  });

  it("GivenASecondRound_WhenAndyRecords_ThenTheEpicAndSpecPrAreCreatedAndTheChatIsGone", async () => {
    const s = await setup();
    await events(await s.send("A weekly summary email"));
    s.model.answer = { chunks: ["Renamed."], usage, toolInput: proposal("Weekly digest") };
    await events(await s.send("Call it a digest"));
    const sent = s.model.calls[1]!;
    expect(sent.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sent.messages[2]!.content).toContain("<current-proposal>");
    expect(sent.messages[2]!.content).toContain("Weekly email");
    // History carries no brief: it goes with the newest message only.
    expect(sent.messages[0]!.content).toBe("A weekly summary email");

    const res = await s.record();
    expect(res.status).toBe(201);
    expect(await json(res)).toMatchObject({
      outcome: "epic",
      epic: { key: "WEB-1", type: "epic", title: "Weekly digest" },
      specPullRequest: { number: 1000 },
    });
    expect(s.host.proposals[0]!.proposal.path).toBe("specs/weekly-summary.md");
    // The epic keeps the idea in Andy's first words, not his later change.
    const view = await s.view();
    expect(view.chat).toBeNull();
    expect(view.draft).toBeNull();
    // Recording twice creates nothing more.
    expect((await s.record()).status).toBe(409);
    expect(await s.tracker.listTickets("web")).toHaveLength(1);
  });

  it("GivenNoProposal_WhenAndyRecords_Then409AndNothingCreated", async () => {
    const s = await setup();
    const res = await s.record();
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/no proposal to record/);
    expect(await s.tracker.listTickets("web")).toEqual([]);
  });

  it("GivenTheSpecFileExists_WhenAndyRecords_Then409AndTheDraftStays", async () => {
    const s = await setup();
    await events(await s.send("A weekly summary email"));
    s.host.files.set("specs/weekly-summary.md", "taken");
    const res = await s.record();
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/already exists/);
    expect(await s.tracker.listTickets("web")).toEqual([]);
    expect((await s.view()).draft).not.toBeNull();
  });

  it("GivenTheDraftCantBeCleared_WhenAndyRecords_ThenNothingIsCreated_AndARetryCreatesOneEpic", async () => {
    const s = await setup();
    await events(await s.send("A weekly summary email"));
    const update = s.tracker.updateProject.bind(s.tracker);
    vi.spyOn(s.tracker, "updateProject").mockRejectedValueOnce(new Error("storage down"));
    expect((await s.record()).status).toBe(500);
    expect(await s.tracker.listTickets("web")).toEqual([]);
    expect(s.host.proposals).toEqual([]);
    expect((await s.view()).draft).not.toBeNull();
    // The epic exists but the PR is unmerged, so only the cleared draft stops a second one.
    vi.mocked(s.tracker.updateProject).mockImplementation(update);
    expect((await s.record()).status).toBe(201);
    expect((await s.record()).status).toBe(409);
    expect(await s.tracker.listTickets("web")).toHaveLength(1);
    expect(s.host.proposals).toHaveLength(1);
  });

  it("GivenAFirstTurnInFlight_WhenAndyStartsOver_ThenTheLateReplyIsDropped", async () => {
    const s = await setup();
    const answer = s.model.turn.bind(s.model);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    vi.spyOn(s.model, "turn").mockImplementation(async (request, onEvent) => {
      await held;
      return answer(request, onEvent);
    });
    const sending = Promise.resolve(s.send("A weekly summary email")).then(events);
    await vi.waitFor(() => expect(s.model.turn).toHaveBeenCalled());
    // The first turn stored an empty conversation before the call, so start over has one to end.
    expect((await s.call(CHAT, { method: "DELETE" })).status).toBe(204);
    release();
    expect((await sending).at(-1)).toMatchObject({
      result: { kind: "failed", reason: /started over/ },
    });
    const view = await s.view();
    expect(view.chat).toBeNull();
    expect(view.draft).toBeNull();
  });

  it("GivenAQuestionInsteadOfAProposal_OrABadOne_WhenATurnEnds_ThenTheReplyIsStoredAndTheDraftKept", async () => {
    const s = await setup();
    await events(await s.send("A weekly summary email"));
    s.model.answer = { chunks: ["The brief rules that out: change it?"], usage };
    expect((await events(await s.send("Add team accounts"))).at(-1)).toMatchObject({
      result: {
        kind: "done",
        reply: "The brief rules that out: change it?",
        draftProblem: null,
        draft: { proposal: { epic: { title: "Weekly email" } } },
      },
    });
    s.model.answer = { chunks: ["Here."], usage, toolInput: { summary: "x" } };
    expect((await events(await s.send("again"))).at(-1)).toMatchObject({
      result: {
        draftProblem: expect.stringMatching(/failed its check/),
        draft: { proposal: { epic: { title: "Weekly email" } } },
      },
    });
    s.model.answer = { chunks: [], usage, toolInput: proposal("Only") };
    expect((await events(await s.send("once more"))).at(-1)).toMatchObject({
      result: { reply: "I updated the proposal." },
    });
  });

  it("GivenNoBriefOnTheDefaultBranch_WhenAndySends_ThenFailedWithWhyAndNoCall", async () => {
    const s = await setup({ brief: false });
    const all = await events(await s.send("An idea"));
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
    const all = await events(await s.send("An idea"));
    expect(all.at(-1)).toMatchObject({ result: { kind: "on" in opts ? "off" : "failed" } });
    const view = await s.view();
    expect(view.chat).toBeNull();
    expect(view.draft).toBeNull();
  });

  it("GivenAFailedTurn_ThenOnlyItsSpendIsStored_AndStartOverClearsIt", async () => {
    const s = await setup();
    s.model.answer = { status: 529 };
    expect((await events(await s.send("An idea"))).at(-1)).toMatchObject({
      result: { kind: "failed", reason: /529/ },
    });
    const first = (await s.view()).chat;
    expect(first.messages).toEqual([]);
    expect(first.spentMicroUsd).toBeGreaterThan(0);
    expect((await s.call(CHAT, { method: "DELETE" })).status).toBe(204);
    expect((await s.view()).chat).toBeNull();
  });

  it.each(["start over", "recording"])(
    "GivenATurnInFlight_WhenAndyDoes%s_ThenTheLateReplyIsDropped",
    async (how) => {
      const s = await setup();
      await events(await s.send("A weekly summary email"));
      const answer = s.model.turn.bind(s.model);
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      vi.spyOn(s.model, "turn").mockImplementation(async (request, onEvent) => {
        await held;
        return answer(request, onEvent);
      });
      s.model.answer = { chunks: ["Late."], usage, toolInput: proposal("Late epic") };
      const sending = Promise.resolve(s.send("more")).then(events);
      await vi.waitFor(() => expect(s.model.turn).toHaveBeenCalled());
      if (how === "start over") {
        expect((await s.call(CHAT, { method: "DELETE" })).status).toBe(204);
      } else {
        expect((await s.record()).status).toBe(201);
      }
      release();
      expect((await sending).at(-1)).toMatchObject({
        result: { kind: "failed", reason: /started over or the proposal was recorded/ },
      });
      const view = await s.view();
      expect(view.chat).toBeNull();
      expect(view.draft).toBeNull();
    },
  );

  it("GivenAStranger_WhenTheyReadSendRecordOrClear_Then403", async () => {
    const s = await setup();
    await events(await s.send("A weekly summary email"));
    expect((await s.call(CHAT, {}, "stranger")).status).toBe(403);
    const body = JSON.stringify({ message: "hi" });
    expect((await s.call(CHAT, { method: "POST", body }, "stranger")).status).toBe(403);
    expect((await s.call(`${CHAT}/record`, { method: "POST" }, "stranger")).status).toBe(403);
    expect((await s.call(CHAT, { method: "DELETE" }, "stranger")).status).toBe(403);
    expect(s.model.calls).toHaveLength(1);
    expect(await s.tracker.listTickets("web")).toEqual([]);
    expect((await s.view()).draft).not.toBeNull();
  });

  it("GivenAnEmptyOrLongMessageOrAnUnknownField_WhenSent_Then400", async () => {
    const s = await setup();
    expect((await s.send(" ")).status).toBe(400);
    expect((await s.send("x".repeat(4_001))).status).toBe(400);
    const res = await s.call(CHAT, {
      method: "POST",
      body: JSON.stringify({ message: "hi", result: {} }),
    });
    expect(res.status).toBe(400);
  });

  it("GivenMcp_WhenIdeateChatSendsReadsAndRecords_ThenTheSameConversationAsTheWeb", async () => {
    const s = await setup();
    await events(await s.send("A weekly summary email"));
    const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
    const turn = await call("ideate_chat", { project: "web", message: "Keep it small" });
    expect(turn.isError).toBe(false);
    expect(turn.data).toMatchObject({ kind: "done", draft: { idea: "A weekly summary email" } });
    const read = await call("ideate_chat", { project: "WEB" });
    expect(read.data).toEqual(await s.view());
    expect(read.data.chat.messages).toHaveLength(4);
    const recorded = await call("ideate_chat_record", { project: "web" });
    expect(recorded.data).toMatchObject({ outcome: "epic", epic: { key: "WEB-1" } });
    expect((await call("ideate_chat", { project: "web" })).data.chat).toBeNull();
    await events(await s.send("Another idea"));
    expect((await call("ideate_chat_reset", { project: "web" })).data).toEqual({ cleared: true });
    expect((await s.view()).draft).toBeNull();
    const rpc = (name: string, args: object) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(runsChatTurn(rpc("ideate_chat", { project: "web", message: "hi" }))).toBe(true);
    expect(runsChatTurn(rpc("ideate_chat", { project: "web" }))).toBe(false);
    expect(runsChatTurn(rpc("ideate_chat_record", { project: "web", message: "hi" }))).toBe(false);
  });
});
