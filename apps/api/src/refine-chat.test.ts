import {
  DEFAULT_ROUTING,
  InMemoryChatModel,
  InMemoryOAuthGrantStore,
  InMemoryRoutingConfigStore,
  InMemorySpendLedger,
  RefineChatStreamEvent,
} from "@andy/contracts";
import { BRIEF_PATH } from "@andy/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { runsChatTurn } from "./mcp/endpoint";
import { mcpCaller } from "./mcp/test-client";

/** AI-436: the refine chat end to end in-process: fake model, ledger, routing, code host. */

const gap = (question: string, cost = "direction") => ({
  question,
  assumption: "Monday, as the brief says.",
  context: "The weekly email needs a day. Nothing sends one today. The build needs it to schedule.",
  options: [
    { label: "Monday", consequence: "Matches the brief." },
    { label: "Sunday", consequence: "A day earlier; the week isn't over." },
  ],
  recommendation: { answer: "Monday", reason: "The brief says so." },
  cost,
  confidence: "sure",
});
const proposal = (gaps: object[] = [gap("Which day should the email go out?")]) => ({
  summary: "**Ask** Email weekly totals.",
  type: "feature",
  size: "M",
  sizeReason: "A job and a template in apps/api.",
  risk: "low",
  riskReason: "One area: apps/api/src/email.ts.",
  confidence: "medium",
  confidenceReason: "The day is a guess.",
  productImpact: "low",
  productImpactReason: "no user notices it",
  architectureImpact: "low",
  architectureImpactReason: "inside one component",
  outOfScope: ["Push notifications"],
  touches: ["apps/api/src/email.ts"],
  body: null,
  acceptanceCriteria: ["WHEN it is Monday 07:00 the system shall email last week's totals"],
  gaps,
});
const usage = {
  inputTokens: 1_000,
  outputTokens: 200,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  fetches: 0,
};

async function setup(opts: { on?: boolean } = {}) {
  const grants = new InMemoryOAuthGrantStore();
  const routing = new InMemoryRoutingConfigStore();
  const model = new InMemoryChatModel({
    chunks: ["One thing ", "to settle."],
    usage,
    toolInput: proposal(),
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
  // Not project AI: its Claude API provider is always on (AI-435), and these tests turn it off.
  await t.tracker.createProject({ name: "Web", key: "WEB", repos: [REPO] });
  // Auto-refine would start a refine task on entry to Up next, and the chat waits for a task.
  await t.tracker.updateProject("web", { autoRefine: false });
  t.host.files.set(BRIEF_PATH, "# Project brief\n\nGoals: log runs.");
  t.host.files.set("docs/architecture/ARCHITECTURE.md", "# Architecture\n\nOne API, one web app.");
  t.host.files.set("apps/api/src/email.ts", "export {};");
  const ticket = async (title: string, extra: object = { upNext: true }) =>
    json(
      await t.call("/api/projects/web/tickets", {
        method: "POST",
        body: JSON.stringify({ title, body: "Runners forget to look.", size: "L", ...extra }),
      }),
    );
  const t1 = await ticket("Weekly email");
  const path = (id: string) => `/api/projects/web/tickets/${id}/refine-chat`;
  const send = (message: string, id: string = t1.id) =>
    t.call(path(id), { method: "POST", body: JSON.stringify({ message }) });
  const view = async (id: string = t1.id) => json(await t.call(path(id)));
  const clear = (id: string = t1.id) => t.call(path(id), { method: "DELETE" });
  const apply = (id: string = t1.id, who?: string) =>
    t.call(`${path(id)}/apply`, { method: "POST" }, who);
  return { ...t, model, grants, send, view, clear, apply, ticket, t1, path };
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
    .map((l) => RefineChatStreamEvent.parse(JSON.parse(l.slice(6))));
}

describe("refine chat", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAnUpNextTicket_WhenAndyStarts_ThenTheReplyStreamsAndTheProposalIsADraftOnly", async () => {
    const s = await setup();
    const res = await s.send("Refine this ticket.");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const all = await events(res);
    expect(all.slice(0, 2)).toEqual([
      { type: "text", text: "One thing " },
      { type: "text", text: "to settle." },
    ]);
    expect(all.at(-1)).toMatchObject({
      type: "result",
      result: {
        kind: "done",
        reply: "One thing to settle.",
        draftProblem: null,
        draft: { proposal: { size: "M", gaps: [{ question: /Which day/ }] } },
      },
    });
    // The context goes as data: no repo tools, nothing fetchable; the proposal tool goes with the turn.
    const sent = s.model.calls[0]!;
    expect(sent).toMatchObject({ fetchHosts: [], outputTool: { name: "propose_refinement" } });
    const first = sent.messages[0]!.content;
    expect(first).toContain(`<ticket>\n{"key":"${s.t1.key}","title":"Weekly email"`);
    expect(first).toContain("<brief>\n# Project brief");
    expect(first).toContain("<architecture>\n# Architecture");
    expect(first).toContain("<files>\napps/api/src/email.ts\n");
    expect(first).toContain("<current-proposal>\nnone yet");
    expect(first.endsWith("Andy:\nRefine this ticket.")).toBe(true);

    const view = await s.view();
    expect(view).toMatchObject({
      status: { on: true },
      problem: null,
      busyWith: null,
      chat: { messages: [{ role: "user" }, { role: "assistant", text: "One thing to settle." }] },
      draft: { proposal: { acceptanceCriteria: [/Monday 07:00/] } },
    });
    expect(view.chat.spentMicroUsd).toBeGreaterThan(0);
    const run = await s.runs.get(view.chat.messages[1].runId);
    expect(run).toMatchObject({ step: "refine-chat", ticketId: null });
    // Nothing changed on the ticket.
    const ticket = await s.tracker.getTicket("web", s.t1.id);
    expect(ticket).toMatchObject({ size: "L", acceptanceCriteria: [], stage: "backlog" });
    expect(await s.tracker.listQuestions({ ticketId: s.t1.id })).toHaveLength(0);
  });

  it("GivenASecondRound_ThenTheCurrentProposalGoesWithTheNewestMessageOnly", async () => {
    const s = await setup();
    await events(await s.send("Refine this ticket."));
    s.model.answer = { chunks: ["Settled."], usage, toolInput: proposal([]) };
    const all = await events(await s.send("1. Which day?\nAnswer: Monday"));
    expect(all.at(-1)).toMatchObject({ result: { draft: { proposal: { gaps: [] } } } });
    const sent = s.model.calls[1]!;
    expect(sent.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(sent.messages[0]!.content).toBe("Refine this ticket.");
    expect(sent.messages[2]!.content).toContain("Which day should the email go out?");
  });

  it("GivenNoProposalOrABadOne_WhenATurnEnds_ThenTheReplyIsStoredAndTheDraftKeptWithWhy", async () => {
    const s = await setup();
    await events(await s.send("Refine this ticket."));
    s.model.answer = { chunks: ["Thinking."], usage };
    expect((await events(await s.send("more"))).at(-1)).toMatchObject({
      result: {
        reply: "Thinking.",
        draftProblem: expect.stringMatching(/no proposal/),
        draft: { proposal: { size: "M" } },
      },
    });
    s.model.answer = { chunks: ["Here."], usage, toolInput: { ...proposal(), type: "epic" } };
    expect((await events(await s.send("again"))).at(-1)).toMatchObject({
      result: {
        draftProblem: expect.stringMatching(/failed its check \(type\)/),
        draft: { proposal: { type: "feature" } },
      },
    });
  });

  it("GivenADraft_WhenAndyApplies_ThenTheTicketHasItsFields_ItsCostlyGapIsAsked_AndTheChatIsGone", async () => {
    const s = await setup();
    await events(await s.send("Refine this ticket."));
    expect((await s.apply(s.t1.id, "stranger")).status).toBe(403);
    const res = await s.apply();
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ asked: 1, assumed: 0, stage: "backlog" });
    const ticket = await s.tracker.getTicket("web", s.t1.id);
    // Andy applied, so his own size (L) is replaced; the body stays (none was proposed).
    expect(ticket).toMatchObject({
      type: "feature",
      size: "M",
      risk: "low",
      confidence: "medium",
      body: "Runners forget to look.",
      touches: ["apps/api/src/email.ts"],
      acceptanceCriteria: ["WHEN it is Monday 07:00 the system shall email last week's totals"],
      needsAttention: true,
    });
    const asked = await s.tracker.listQuestions({ ticketId: s.t1.id, status: "open" });
    expect(asked).toMatchObject([{ text: "Which day should the email go out?" }]);
    expect(await s.view()).toMatchObject({
      chat: null,
      draft: null,
      problem: expect.stringMatching(/1 open question/),
    });
    // Nothing left to apply, and a ticket with an open question isn't chat-refined.
    expect((await s.apply()).status).toBe(409);
    expect((await s.send("more")).status).toBe(409);
    expect(s.model.calls).toHaveLength(1);
  });

  it("GivenTheTicketWasEditedAfterTheProposal_WhenAndyApplies_ThenItIsRefusedAndTheProposalKept", async () => {
    const s = await setup();
    await events(await s.send("Refine this ticket."));
    await new Promise((r) => setTimeout(r, 5)); // a later `updatedAt` than the turn read
    await s.tracker.updateTicket("web", s.t1.id, { fields: { title: "Monthly email" } }, "andy");
    const res = await s.apply();
    expect(res.status).toBe(409);
    expect(JSON.stringify(await json(res))).toMatch(/changed since this proposal/);
    expect(await s.view()).toMatchObject({ draft: { proposal: { size: "M" } } });
    expect((await s.tracker.getTicket("web", s.t1.id))!.size).toBe("L");
    // Another round reads the ticket again; then it applies.
    await events(await s.send("I renamed it."));
    expect((await s.apply()).status).toBe(200);
  });

  it("GivenNothingLeftToAsk_WhenAndyApplies_ThenAssumptionsAreRecordedAndTheTicketIsReady", async () => {
    const s = await setup();
    s.model.answer = {
      chunks: ["Ready."],
      usage,
      toolInput: proposal([gap("Should the email link to the app?", "reversible")]),
    };
    await events(await s.send("Refine this ticket."));
    expect(await json(await s.apply())).toMatchObject({ asked: 0, assumed: 1, stage: "ready" });
    const ticket = await s.tracker.getTicket("web", s.t1.id);
    expect(ticket).toMatchObject({ stage: "ready", needsAttention: false });
    expect(ticket!.refineAssumptions).toMatchObject([
      { text: "Monday, as the brief says.", status: "assumed" },
    ]);
    const events_ = await s.tracker.listEvents("web", s.t1.id);
    expect(events_.at(-1)).toMatchObject({ actor: "user:andy" });
  });

  it("GivenARefineChatUnderWay_WhenAndyOpensAnotherTickets_ThenItIsBusyAndCanBeDiscardedFromThere", async () => {
    const s = await setup();
    const t2 = await s.ticket("Share a run");
    await events(await s.send("Refine this ticket."));
    expect(await s.view(t2.id)).toMatchObject({
      chat: null,
      draft: null,
      busyWith: { ticketId: s.t1.id, key: s.t1.key, title: "Weekly email" },
    });
    const res = await s.send("Refine this ticket.", t2.id);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/refine chat for .*Weekly email is under way/);
    // Starting over from the other ticket's panel leaves this one alone.
    expect((await s.clear(t2.id)).status).toBe(204);
    expect((await s.view()).chat).not.toBeNull();
    expect((await s.clear()).status).toBe(204);
    expect((await s.view(t2.id)).busyWith).toBeNull();
    const next = await s.send("Refine this ticket.", t2.id);
    expect(next.status).toBe(200);
    await events(next);
    expect(s.model.calls).toHaveLength(2);
  });

  it("GivenATicketThatCantBeRefinedInChat_WhenAndySends_Then409WithWhyAndNoCall", async () => {
    const s = await setup();
    // AI-632: an Ideas ticket can be refined in chat; one past the backlog can't.
    const idea = await s.ticket("Someday", {});
    expect((await s.view(idea.id)).problem).toBeNull();
    await s.tracker.updateTicket(
      "web",
      idea.id,
      { stage: { to: "ready", forced: true, reason: "test" } },
      "system",
    );
    expect((await s.view(idea.id)).problem).toMatch(/past the backlog/);
    const res = await s.send("Refine this ticket.", idea.id);
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/past the backlog/);
    const epic = await s.ticket("Big thing", { type: "epic" });
    expect((await json(await s.send("Refine this ticket.", epic.id))).error).toMatch(/is an epic/);
    const gone = "00000000-0000-4000-8000-000000000000";
    expect((await s.send("Refine this ticket.", gone)).status).toBe(404);
    expect((await s.call(s.path(gone))).status).toBe(404);
    expect((await s.call(s.path(s.t1.id), {}, "stranger")).status).toBe(403);
    // A refine task in flight on the ticket: the chat waits for it.
    const started = await s.call(`/api/projects/web/tickets/${s.t1.id}/runs`, {
      method: "POST",
      body: JSON.stringify({ step: "refine" }),
    });
    expect(started.status).toBe(201);
    expect((await s.view()).problem).toMatch(/agent task is running/);
    expect((await s.send("Refine this ticket.")).status).toBe(409);
    expect(s.model.calls).toHaveLength(0);
  });

  it("GivenATicketThatLeftTheBacklog_WhenAndyApplies_Then409AndTheProposalIsKept", async () => {
    const s = await setup();
    await events(await s.send("Refine this ticket."));
    await s.tracker.updateTicket(
      "web",
      s.t1.id,
      { stage: { to: "in_progress", forced: true, reason: "test" } },
      "system",
    );
    const res = await s.apply();
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/past the backlog/);
    expect((await s.view()).draft).not.toBeNull();
    expect(await s.tracker.getTicket("web", s.t1.id)).toMatchObject({ size: "L" });
  });

  it("GivenChatOffOrARepoThatCantBeRead_ThenOffSaysWhy_AndATurnStillRunsOnTheTicketAlone", async () => {
    const off = await setup({ on: false });
    expect((await off.view()).status).toMatchObject({ on: false, reason: /Claude API/ });
    expect((await events(await off.send("Refine this ticket."))).at(-1)).toMatchObject({
      result: { kind: "off" },
    });
    expect((await off.view()).chat).toBeNull();

    const s = await setup();
    vi.spyOn(s.host, "listTree").mockRejectedValue(new Error("rate limited"));
    expect((await events(await s.send("Refine this ticket."))).at(-1)).toMatchObject({
      result: { kind: "done" },
    });
    const first = s.model.calls[0]!.messages[0]!.content;
    expect(first).toContain("<brief>\nnone to read");
    expect(first).toContain("<files>\nnone to read");
    expect(first).toContain('"title":"Weekly email"');
  });

  it("GivenTheMcpTools_ThenTheyReachTheSameConversationAndApply", async () => {
    const s = await setup();
    const call = await mcpCaller(s.app, s.grants, `${PUBLIC_URL}/mcp`);
    const args = { ticket: s.t1.key };
    const turn = await call("refine_chat", { ...args, message: "Refine this ticket." });
    expect(turn.data).toMatchObject({ kind: "done", draft: { proposal: { size: "M" } } });
    const read = await call("refine_chat", args);
    const view = await s.view();
    // AI-911: the web's pre-filled answers, as one message to send as-is or edit.
    expect(read.data).toEqual({
      ...view,
      recommendedReply: `1. Which day should the email go out?\nAnswer: ${view.draft!.proposal.gaps[0]!.assumption}`,
    });
    expect(read.data.chat.messages).toHaveLength(2);
    expect((await call("refine_chat_reset", args)).data).toEqual({ cleared: true });
    expect((await s.view()).chat).toBeNull();
    expect((await call("refine_chat_apply", args)).isError).toBe(true);
    await call("refine_chat", { ...args, message: "Refine this ticket." });
    const done = await call("refine_chat_apply", args);
    expect(done.data).toMatchObject({ asked: 1, stage: "backlog" });
    const rpc = (name: string, a: object) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: a },
    });
    expect(runsChatTurn(rpc("refine_chat", { ...args, message: "hi" }))).toBe(true);
    expect(runsChatTurn(rpc("refine_chat", args))).toBe(false);
    expect(runsChatTurn(rpc("refine_chat_apply", { ...args, message: "hi" }))).toBe(false);
  });
});
