import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  SECTION_CHAT_LIMITS,
  SectionChatStreamEvent,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";

/** AI-742: Ask for changes end to end in-process: fake model, ledger, routing and code host. */

const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};
const USERS = "Clinic managers who book rooms for their staff.";

async function setup(opts: { on?: boolean } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const routing = new InMemoryRoutingConfigStore();
  const model = new InMemoryChatModel({
    chunks: ["I rewrote ", "Users."],
    usage,
    toolInput: { edits: [{ sectionId: "product.users", markdown: USERS }] },
  });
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
  // Not project AI: its chat provider is always on (AI-435), and these tests turn it off.
  await t.tracker.createProject({ name: "AI", key: "WEB", repos: [REPO] });
  t.host.files.set("docs/product/users.md", "Andy only.\n");
  const send = (message: string) =>
    t.call("/api/projects/web/ask", { method: "POST", body: JSON.stringify({ message }) });
  return { ...t, model, grants, send };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
const json = async (res: Response): Promise<any> => res.json();

async function events(res: Response) {
  const body = await res.text();
  return body
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => SectionChatStreamEvent.parse(JSON.parse(l.slice(6))));
}

describe("ask for changes", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenChatOn_WhenTheOwnerSendsAnAsk_ThenTheReplyStreamsAndEachProposalIsStoredAsAnEdit", async () => {
    const s = await setup();
    const all = await events(await s.send("rewrite Users for clinic managers"));
    expect(all.slice(0, 2)).toEqual([
      { type: "text", text: "I rewrote " },
      { type: "text", text: "Users." },
    ]);
    expect(all.at(-1)).toMatchObject({
      type: "result",
      result: {
        kind: "done",
        reply: "I rewrote Users.",
        problem: null,
        proposals: [{ sectionId: "product.users", status: "proposed", replaced: null }],
      },
    });
    // The turn runs on the chat step with the edits tool and sees the current section text.
    expect(s.model.calls[0]).toMatchObject({
      fetchHosts: [],
      outputTool: { name: "propose_edits" },
    });
    expect(JSON.stringify(s.model.calls[0]!.messages)).toContain("Andy only.");

    const project = (await s.tracker.getProject("web"))!;
    expect(project.pendingSectionChanges).toEqual([
      expect.objectContaining({ sectionId: "product.users", markdown: USERS, source: "chat" }),
    ]);
    const page = await json(await s.call("/api/projects/web/sections/product"));
    const users = page.sections.find((x: { id: string }) => x.id === "product.users");
    expect(users.pending).toMatchObject({ markdown: USERS, source: "chat" });
  });

  it("GivenAProposal_WhenTheOwnerDiscardsIt_ThenTheEditGoesAndKeepIsRefusedAfter", async () => {
    const s = await setup();
    await events(await s.send("rewrite Users"));
    const view = await json(await s.call("/api/projects/web/ask"));
    const id = view.proposals[0].id;
    const act = (action: string) =>
      s.call(`/api/projects/web/ask/proposals/${id}`, {
        method: "POST",
        body: JSON.stringify({ action }),
      });
    const discarded = await json(await act("discard"));
    expect(discarded.proposals[0].status).toBe("discarded");
    expect((await s.tracker.getProject("web"))!.pendingSectionChanges).toEqual([]);
    expect((await act("keep")).status).toBe(409);
  });

  it("GivenAnEarlierTypedEdit_WhenTheChatProposalIsDiscarded_ThenTheTypedEditIsBack", async () => {
    const s = await setup();
    await s.call("/api/projects/web/section-changes/product.users", {
      method: "PUT",
      body: JSON.stringify({ markdown: "Typed by Andy." }),
    });
    const done = await events(await s.send("rewrite Users"));
    const result = done.at(-1)!;
    if (result.type !== "result" || result.result.kind !== "done") throw new Error("no result");
    const proposal = result.result.proposals[0]!;
    expect(proposal.replaced).toBe("Typed by Andy.");
    await s.call(`/api/projects/web/ask/proposals/${proposal.id}`, {
      method: "POST",
      body: JSON.stringify({ action: "discard" }),
    });
    expect((await s.tracker.getProject("web"))!.pendingSectionChanges).toEqual([
      expect.objectContaining({
        sectionId: "product.users",
        markdown: "Typed by Andy.",
        source: "owner",
      }),
    ]);
  });

  it("GivenAnEarlierChatEdit_WhenTheLaterProposalIsDiscarded_ThenTheEarlierOneKeepsSourceChat", async () => {
    const s = await setup();
    await events(await s.send("rewrite Users"));
    s.model.answer = {
      chunks: ["Shorter."],
      usage,
      toolInput: { edits: [{ sectionId: "product.users", markdown: "Shorter." }] },
    };
    const done = (await events(await s.send("shorter"))).at(-1)!;
    if (done.type !== "result" || done.result.kind !== "done") throw new Error("no result");
    const second = done.result.proposals.at(-1)!;
    expect(second).toMatchObject({ replaced: USERS, replacedSource: "chat" });
    await s.call(`/api/projects/web/ask/proposals/${second.id}`, {
      method: "POST",
      body: JSON.stringify({ action: "discard" }),
    });
    expect((await s.tracker.getProject("web"))!.pendingSectionChanges).toEqual([
      expect.objectContaining({ sectionId: "product.users", markdown: USERS, source: "chat" }),
    ]);
  });

  it("GivenTheEditWasSentOrRemoved_WhenTheOwnerDiscardsTheProposal_ThenItIsRefusedAndStaysOpen", async () => {
    const s = await setup();
    await events(await s.send("rewrite Users"));
    const id = (await json(await s.call("/api/projects/web/ask"))).proposals[0].id;
    // As when its docs PR merged and reconcile cleared it, or Andy discarded it on the section.
    await s.tracker.updateProject("web", { pendingSectionChanges: [] });
    const res = await s.call(`/api/projects/web/ask/proposals/${id}`, {
      method: "POST",
      body: JSON.stringify({ action: "discard" }),
    });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/no stored edit/);
    const view = await json(await s.call("/api/projects/web/ask"));
    expect(view.proposals[0].status).toBe("proposed");
  });

  it("GivenTwoKeepsAtOnce_WhenBothWrite_ThenNeitherIsLost", async () => {
    const s = await setup();
    s.model.answer = {
      chunks: ["Both."],
      usage,
      toolInput: {
        edits: [
          { sectionId: "product.users", markdown: USERS },
          { sectionId: "product.goals", markdown: "No double bookings." },
        ],
      },
    };
    s.host.files.set("docs/product/goals.md", "Old.\n");
    await events(await s.send("rewrite Users and Goals"));
    const view = await json(await s.call("/api/projects/web/ask"));
    expect(view.proposals).toHaveLength(2);
    // The tracker yields between its read and its write, so unserialised writes would interleave.
    const keep = (id: string) =>
      s.call(`/api/projects/web/ask/proposals/${id}`, {
        method: "POST",
        body: JSON.stringify({ action: "keep" }),
      });
    const get = s.tracker.getProject.bind(s.tracker);
    vi.spyOn(s.tracker, "getProject").mockImplementation(async (id) => {
      const project = await get(id);
      await new Promise((r) => setTimeout(r, 5));
      return project;
    });
    await Promise.all(view.proposals.map((p: { id: string }) => keep(p.id)));
    const after = (await s.tracker.getProject("web"))!.sectionChatProposals;
    expect(after.map((p) => p.status)).toEqual(["kept", "kept"]);
  });

  it.each([
    ["message", { rounds: SECTION_CHAT_LIMITS.rounds }, /message cap/],
    ["spend", { spentMicroUsd: SECTION_CHAT_LIMITS.maxMicroUsd }, /spend cap/],
    ["character", { chars: SECTION_CHAT_LIMITS.chars }, /character cap/],
  ])(
    "GivenAChatAtIts%sCap_WhenTheOwnerSends_Then409NamingTheCapAndNoCall",
    async (_cap, at, error) => {
      const s = await setup();
      await events(await s.send("rewrite Users"));
      const chat = (await s.tracker.getProject("web"))!.sectionChat!;
      const filler = {
        role: "user" as const,
        text: "x",
        at: chat.startedAt,
        runId: null,
        fetched: [],
      };
      await s.tracker.updateProject("web", {
        sectionChat: {
          ...chat,
          ...("spentMicroUsd" in at ? { spentMicroUsd: at.spentMicroUsd } : {}),
          messages:
            "rounds" in at
              ? Array.from({ length: at.rounds }, () => filler)
              : "chars" in at
                ? Array.from({ length: 4 }, () => ({
                    ...filler,
                    role: "assistant" as const,
                    text: "x".repeat(at.chars / 4),
                  }))
                : chat.messages,
        },
      });
      const res = await s.send("more");
      expect(res.status).toBe(409);
      expect((await json(res)).error).toMatch(error);
      expect(s.model.calls).toHaveLength(1);
    },
  );

  it("GivenChatOff_WhenTheOwnerReadsOrSends_ThenItSaysWhy", async () => {
    const s = await setup({ on: false });
    const view = await json(await s.call("/api/projects/web/ask"));
    expect(view.status.on).toBe(false);
    expect(view.status.reason).toMatch(/\S/);
    const result = (await events(await s.send("rewrite Users"))).at(-1);
    expect(result).toMatchObject({ type: "result", result: { kind: "off" } });
    expect(s.model.calls).toHaveLength(0);
  });

  it("GivenAFailedTurn_WhenTheOwnerSends_ThenTheResultSaysWhyAndNothingIsStored", async () => {
    const s = await setup();
    s.model.answer = { status: 500, reason: "provider down" };
    const result = (await events(await s.send("rewrite Users"))).at(-1);
    expect(result).toMatchObject({ type: "result", result: { kind: "failed" } });
    const project = (await s.tracker.getProject("web"))!;
    expect(project.pendingSectionChanges).toEqual([]);
    expect(project.sectionChatProposals).toEqual([]);
  });

  it("GivenMcp_WhenAskForChangesSendsAndReads_ThenItContinuesTheWebConversation", async () => {
    const s = await setup();
    await events(await s.send("rewrite Users from the web"));
    const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
    const turn = await call("ask_for_changes", { project: "web", message: "and shorter" });
    expect(turn.isError).toBe(false);
    expect(turn.data).toMatchObject({ kind: "done", reply: "I rewrote Users." });
    // The second turn carries the web's first round as history.
    expect(s.model.calls[1]!.messages[0]).toMatchObject({
      role: "user",
      content: "rewrite Users from the web",
    });
    const read = await call("ask_for_changes", { project: "WEB" });
    expect(read.data).toEqual(await json(await s.call("/api/projects/web/ask")));
    expect(read.data.chat.messages).toHaveLength(4);
    expect((await call("ask_for_changes_reset", { project: "web" })).data).toEqual({
      cleared: true,
    });
    const after = (await call("ask_for_changes", { project: "web" })).data;
    expect(after.chat).toBeNull();
    expect(after.proposals).toEqual([]);
  });
});
