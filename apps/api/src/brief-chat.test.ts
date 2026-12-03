import {
  BRIEF_CHAT_LIMITS,
  BriefChatStreamEvent,
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  type BriefDraftOutput,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REQUEST_TIMEOUT_MS } from "./app";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { runsChatTurn } from "./mcp/endpoint";
import { mcpCaller } from "./mcp/test-client";
import { hashToken, newToken } from "./mcp/tokens";

/** AI-421: the brief chat end to end in-process: fake model, ledger, routing and code host. */

const answers: BriefDraftOutput["answers"] = {
  idea: "A control plane for agent-driven development.",
  problem: "Side projects take too much keyboard time.",
  users: "Andy.",
  business: "None.",
  vision: "",
  goals: ["Minimal keyboard time"],
  nonGoals: [],
  stack: "",
  cloud: "",
  environments: "",
  constraints: "",
  qualityBar: "",
  design: "",
  openQuestions: [],
};
/** AI-502: a required open decision the first draft asks. */
const WHO_PAYS = {
  question: "Who pays?",
  required: true,
  context: "The notes don't say whether it earns money.",
  options: [
    { label: "Nobody", consequence: "A personal tool; no billing." },
    { label: "Subscribers", consequence: "Billing and accounts in v1." },
  ],
  recommendation: { answer: "Nobody", reason: "The notes name only Andy as a user." },
};
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 1,
};

async function setup(opts: { on?: boolean; key?: boolean } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const routing = new InMemoryRoutingConfigStore();
  const model = new InMemoryChatModel(
    {
      chunks: ["I drafted ", "the idea."],
      usage,
      fetched: ["https://example.com/page", "https://other.com/x"],
      toolInput: { answers, questions: [WHO_PAYS], research: "## Notes\nFrom the notes." },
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
  const send = (message: string) =>
    t.call("/api/projects/web/brief/chat", { method: "POST", body: JSON.stringify({ message }) });
  return { ...t, model, grants, send };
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
    .map((l) => BriefChatStreamEvent.parse(JSON.parse(l.slice(6))));
}

describe("brief chat", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenChatOn_WhenAndySendsNotes_ThenTheReplyStreamsAndTheDraftAndConversationAreStored", async () => {
    const s = await setup();
    const res = await s.send("My notes: https://example.com/page and more");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const all = await events(res);
    expect(all.slice(0, 4)).toEqual([
      { type: "fetch", url: "https://example.com/page", ok: true },
      { type: "fetch", url: "https://other.com/x", ok: false },
      { type: "text", text: "I drafted " },
      { type: "text", text: "the idea." },
    ]);
    const last = all.at(-1)!;
    expect(last).toMatchObject({
      type: "result",
      result: {
        kind: "done",
        reply: "I drafted the idea.",
        draftProblem: null,
        draft: {
          output: {
            answers: { idea: answers.idea },
            questions: [{ question: "Who pays?" }],
            research: "## Notes\nFrom the notes.",
            sources: [
              { ref: "https://example.com/page", read: true },
              { ref: "https://other.com/x", read: false },
            ],
          },
        },
      },
    });
    // Only the host Andy linked is fetchable; the draft tool goes with the turn.
    expect(s.model.calls[0]).toMatchObject({
      fetchHosts: ["example.com"],
      outputTool: { name: "propose_draft" },
    });

    const view = await json(await s.call("/api/projects/web/brief/chat"));
    expect(view).toMatchObject({
      status: { on: true },
      chat: {
        messages: [
          { role: "user", text: "My notes: https://example.com/page and more" },
          { role: "assistant", text: "I drafted the idea." },
        ],
      },
      draft: { output: { questions: [{ question: "Who pays?" }] } },
    });
    expect(view.chat.spentMicroUsd).toBeGreaterThan(0);
    // "Use this draft" reads the same draft as an agent's.
    const draft = await json(await s.call("/api/projects/web/brief/draft"));
    expect(draft.draft.runId).toBe(view.chat.messages[1].runId);
  });

  it("GivenASecondRound_WhenAndyAnswers_ThenHistoryAndTheCurrentDraftGoWithIt", async () => {
    const s = await setup();
    await events(await s.send("notes"));
    s.model.answer = { chunks: ["Settled."], usage, toolInput: { answers, questions: [] } };
    const all = await events(await s.send("Q: Who pays?\nA: Nobody; see https://pay.com"));
    expect(all.at(-1)).toMatchObject({
      result: {
        kind: "done",
        draft: { output: { questions: [], research: "## Notes\nFrom the notes." } },
      },
    });
    const sent = s.model.calls[1]!;
    expect(sent.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sent.messages[2]!.content).toContain("<current-draft>");
    expect(sent.messages[2]!.content).toContain("Who pays?");
    expect(sent.fetchHosts).toEqual(["pay.com"]);
  });

  it("GivenADraftWithARequiredQuestion_WhenAndyAnswersIt_ThenAChatTurnRedraftsWithTheAnswer", async () => {
    const s = await setup();
    await events(await s.send("notes"));
    const { draft } = await json(await s.call("/api/projects/web/brief/draft"));
    expect(draft.answers).toEqual([]);
    s.model.answer = { chunks: ["Redrafted."], usage, toolInput: { answers, questions: [] } };
    const res = await s.call("/api/projects/web/brief/draft/answers", {
      method: "POST",
      body: JSON.stringify({ draftedAt: draft.draftedAt, question: 0, answer: "Nobody" }),
    });
    expect(res.status).toBe(200);
    const out = await json(res);
    expect(out).toMatchObject({
      redraft: { kind: "chat", reply: "Redrafted." },
      draft: { output: { questions: [] }, answers: [] },
    });
    const sent = s.model.calls[1]!.messages.at(-1)!.content;
    expect(sent).toContain("<answers>");
    expect(sent).toContain('"answer":"Nobody"');
    expect(sent).toContain("I answered your open questions");
    // The old stamp is refused now: the brief was redrafted.
    const stale = await s.call("/api/projects/web/brief/draft/answers", {
      method: "POST",
      body: JSON.stringify({ draftedAt: draft.draftedAt, question: 0, answer: "Nobody" }),
    });
    expect(stale.status).toBe(409);
    // Nothing to redraft by hand: no answer on the new draft.
    const byHand = await s.call("/api/projects/web/brief/draft/redraft", { method: "POST" });
    expect(byHand.status).toBe(409);
  });

  it("GivenNoDraftHandedBack_WhenATurnEnds_ThenTheReplyIsStoredAndTheDraftKept", async () => {
    const s = await setup();
    await events(await s.send("notes"));
    s.model.answer = { chunks: ["Just chatting."], usage, toolInput: { answers: {} } };
    const all = await events(await s.send("hello"));
    expect(all.at(-1)).toMatchObject({
      result: {
        kind: "done",
        reply: "Just chatting.",
        draftProblem: expect.stringMatching(/failed its check/),
        draft: { output: { questions: [{ question: "Who pays?" }] } },
      },
    });
  });

  it.each([
    [{ on: false }, /provider is off/],
    [{ key: false }, /key is not set/],
  ])("GivenChatOff%j_WhenAndySends_ThenOffWithWhyAndNothingStored", async (opts, why) => {
    const s = await setup(opts);
    const view = await json(await s.call("/api/projects/web/brief/chat"));
    expect(view.status).toMatchObject({ on: false, reason: expect.stringMatching(why) });
    const all = await events(await s.send("notes"));
    expect(all.at(-1)!.type).toBe("result");
    expect(all.at(-1)).toMatchObject({ result: { kind: "on" in opts ? "off" : "failed" } });
    expect((await json(await s.call("/api/projects/web/brief/chat"))).chat).toBeNull();
  });

  it("GivenAFirstTurnThatFailsAfterSpending_ThenOnlyItsSpendIsStoredAgainstTheCap", async () => {
    const s = await setup();
    s.model.answer = { status: 529 };
    const all = await events(await s.send("notes"));
    expect(all.at(-1)).toMatchObject({ result: { kind: "failed", reason: /529/ } });
    const first = (await json(await s.call("/api/projects/web/brief/chat"))).chat;
    expect(first.messages).toEqual([]);
    expect(first.spentMicroUsd).toBeGreaterThan(0);
    // A resend adds to it, so the conversation's cap sees every failed try.
    await events(await s.send("notes"));
    const second = (await json(await s.call("/api/projects/web/brief/chat"))).chat;
    expect(second.spentMicroUsd).toBeGreaterThan(first.spentMicroUsd);
  });

  it("GivenAFirstTurnRejectedUnbilled_ThenNothingIsStored", async () => {
    const s = await setup();
    s.model.answer = { status: 401 };
    const all = await events(await s.send("notes"));
    expect(all.at(-1)).toMatchObject({ result: { kind: "failed" } });
    expect((await json(await s.call("/api/projects/web/brief/chat"))).chat).toBeNull();
  });

  it.each(["start over", "MCP reset"])(
    "GivenATurnInFlight_WhenAndyDoes%s_ThenTheLateReplyIsDroppedAndNothingComesBack",
    async (how) => {
      const s = await setup();
      const answer = s.model.turn.bind(s.model);
      let release: () => void = () => {};
      const held = new Promise<void>((r) => (release = r));
      vi.spyOn(s.model, "turn").mockImplementation(async (request, onEvent) => {
        await held;
        return answer(request, onEvent);
      });
      const sending = Promise.resolve(s.send("notes")).then(events);
      await vi.waitFor(() => expect(s.model.turn).toHaveBeenCalled());
      if (how === "start over") {
        expect((await s.call("/api/projects/web/brief/chat", { method: "DELETE" })).status).toBe(
          204,
        );
      } else {
        const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
        expect((await call("brief_chat_reset", { project: "web" })).isError).toBe(false);
      }
      release();
      expect((await sending).at(-1)).toMatchObject({
        result: { kind: "failed", reason: /started over/ },
      });
      const view = await json(await s.call("/api/projects/web/brief/chat"));
      expect(view.chat).toBeNull();
      expect(view.draft).toBeNull();
    },
  );

  it("GivenATurnInFlight_WhenTheBriefIsProposed_ThenTheLateReplyIsDropped", async () => {
    const s = await setup();
    await events(await s.send("notes"));
    const answer = s.model.turn.bind(s.model);
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    vi.spyOn(s.model, "turn").mockImplementation(async (request, onEvent) => {
      await held;
      return answer(request, onEvent);
    });
    const sending = Promise.resolve(s.send("more")).then(events);
    await vi.waitFor(() => expect(s.model.turn).toHaveBeenCalled());
    const brief = {
      ...answers,
      projectName: "AI",
      vision: "Less keyboard time.",
      stack: "TypeScript.",
      cloud: "GCP.",
      environments: "Prod.",
      constraints: "Public repo.",
      qualityBar: "Tests.",
      design: "Plain.",
    };
    const submitted = await s.call("/api/projects/web/brief", {
      method: "POST",
      body: JSON.stringify(brief),
    });
    expect(submitted.status).toBe(201);
    release();
    expect((await sending).at(-1)).toMatchObject({ result: { kind: "failed" } });
    const view = await json(await s.call("/api/projects/web/brief/chat"));
    expect(view.chat).toBeNull();
    expect(view.draft).toBeNull();
  });

  it("GivenSlowRequests_WhenTheyPass60s_Then504_ExceptAnMcpChatTurn", async () => {
    const s = await setup();
    const token = newToken();
    await s.grants.put(hashToken(token), {
      kind: "access",
      clientId: "https://claude.ai/oauth/mcp-client-metadata",
      email: "andy@example.com",
      uid: "andy",
      resource: `${PUBLIC_URL}/mcp`,
      scope: "",
      redirectUri: null,
      codeChallenge: null,
      expiresAt: "2999-01-01T00:00:00.000Z",
    });
    const mcp = (args: object) =>
      Promise.resolve(
        s.app.request(`${PUBLIC_URL}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "brief_chat", arguments: { project: "web", ...args } },
          }),
        }),
      );
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const answer = s.model.turn.bind(s.model);
    vi.spyOn(s.model, "turn").mockImplementation(async (request, onEvent) => {
      await held;
      return answer(request, onEvent);
    });
    const available = s.model.available.bind(s.model);
    vi.spyOn(s.model, "available").mockImplementation(async () => {
      await held;
      return available();
    });
    vi.useFakeTimers();
    try {
      // A read (REST and MCP) stuck on the key check, and an MCP turn stuck on the model.
      const slowRest = Promise.resolve(s.call("/api/projects/web/brief/chat"));
      const slowMcp = mcp({});
      const turn = mcp({ message: "notes" });
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 1);
      for (const res of [await slowRest, await slowMcp]) {
        expect(res.status).toBe(504);
        expect(await json(res)).toEqual({ error: "the request took too long" });
      }
      release();
      await vi.advanceTimersByTimeAsync(1);
      const done = await turn;
      expect(done.status).toBe(200);
      expect(JSON.stringify(await json(done))).toContain("I drafted the idea.");
    } finally {
      vi.useRealTimers();
    }
  });

  it("GivenJsonRpcBodies_ThenOnlyABriefChatCallWithAMessageRunsAChatTurn", () => {
    const call = (name: string, args: object) => ({
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(runsChatTurn(call("brief_chat", { project: "web", message: "hi" }))).toBe(true);
    expect(runsChatTurn([call("status", {}), call("brief_chat", { message: "hi" })])).toBe(true);
    expect(runsChatTurn(call("brief_chat", { project: "web" }))).toBe(false);
    expect(runsChatTurn(call("status", { message: "hi" }))).toBe(false);
    expect(runsChatTurn({ method: "tools/list" })).toBe(false);
    expect(runsChatTurn(null)).toBe(false);
  });

  it("GivenAConversationAtItsSpendCap_WhenAndySends_Then409AndNoCall", async () => {
    const s = await setup();
    await events(await s.send("notes"));
    const project = (await s.tracker.getProject("web"))!;
    await s.tracker.updateProject("web", {
      briefChat: { ...project.briefChat!, spentMicroUsd: BRIEF_CHAT_LIMITS.maxMicroUsd },
    });
    const res = await s.send("more");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/start over/);
    expect(s.model.calls).toHaveLength(1);
  });

  it("GivenAConversation_WhenAndyStartsOver_ThenItGoesAndTheDraftStays", async () => {
    const s = await setup();
    await events(await s.send("notes"));
    const res = await s.call("/api/projects/web/brief/chat", { method: "DELETE" });
    expect(res.status).toBe(204);
    const view = (await json(await s.call("/api/projects/web/brief/chat"))) as {
      chat: unknown;
      draft: unknown;
    };
    expect(view.chat).toBeNull();
    expect(view.draft).not.toBeNull();
  });

  it("GivenABlankMessage_WhenSent_Then400", async () => {
    const s = await setup();
    expect((await s.send("   ")).status).toBe(400);
  });

  it("GivenMcp_WhenBriefChatSendsAndReads_ThenTheSameConversationAsTheWeb", async () => {
    const s = await setup();
    await events(await s.send("notes from the web"));
    const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
    const turn = await call("brief_chat", { project: "web", message: "Q: Who pays?\nA: Nobody" });
    expect(turn.isError).toBe(false);
    expect(turn.data).toMatchObject({ kind: "done", reply: "I drafted the idea." });
    const read = await call("brief_chat", { project: "WEB" });
    const viaRest = await json(await s.call("/api/projects/web/brief/chat"));
    expect(read.data).toEqual(viaRest);
    expect(read.data.chat.messages).toHaveLength(4);
    expect((await call("brief_chat_reset", { project: "web" })).data).toEqual({ cleared: true });
    expect((await call("brief_chat", { project: "web" })).data.chat).toBeNull();
  });
});
