import {
  DEFAULT_ROUTING,
  EpicDraftStreamEvent,
  InMemoryChatModel,
  InMemoryEpicBreakdownStore,
  InMemoryMilestoneStore,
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

/**
 * AI-527: drafting an epic's tickets directly on Claude, in-process: fake model, ledger, routing
 * and code host. With chat off the plan-epic agent task still drafts.
 */

const ticket = (title: string, blockedBy: number[] = []) => ({
  title,
  type: "feature",
  size: "S",
  sizeReason: "One form.",
  body: "A form that saves a run.",
  acceptanceCriteria: ["When Andy saves a run, the system shall list it."],
  touches: [],
  blockedBy,
});
const question = {
  question: "Which units?",
  required: true,
  context: "Changes ticket 1's form.",
  options: [
    { label: "Kilometres", consequence: "Metric." },
    { label: "Miles", consequence: "Imperial." },
  ],
  recommendation: { answer: "Kilometres", reason: "Most runners." },
};
const draft = (titles: string[], questions: unknown[] = []) => ({
  summary: "Form first, then the list.",
  tickets: titles.map((t, i) => ticket(t, i > 0 ? [i - 1] : [])),
  questions,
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
  const milestones = new InMemoryMilestoneStore();
  const model = new InMemoryChatModel({
    chunks: ["Two tickets, ", "form first."],
    usage,
    toolInput: draft(["Log a run", "List runs"]),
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
      milestones,
      epicBreakdowns: new InMemoryEpicBreakdownStore(),
    },
  );
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  // Not project AI: its Claude API provider is always on (AI-435), and these tests turn it off.
  const project = await t.tracker.createProject({ name: "Trail log", key: "TRL", repos: [REPO] });
  await t.tracker.updateProject(project.id, { runsAtOnce: 4 });
  t.host.files.set(BRIEF_PATH, "# Project brief\n\nGoals: log runs.");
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
    status: "approved",
    createdAt: "2026-11-25T00:00:00.000Z",
    updatedAt: "2026-11-25T00:00:00.000Z",
  });
  await t.tracker.updateTicket(project.id, epic.id, { fields: { milestoneId: "m1" } }, "andy");
  const base = `/api/projects/${project.id}/tickets/${epic.id}/breakdown`;
  const startDraft = async () => events(await t.call(`${base}/draft`, { method: "POST" }));
  const view = async () => json(await t.call(base));
  const decide = (body: unknown) =>
    t.call(`${base}/decision`, { method: "POST", body: JSON.stringify(body) });
  const mcp = await mcpCaller(t.app, grants, `${PUBLIC_URL}/mcp`);
  return { ...t, model, project, epic, startDraft, view, decide, mcp, base };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
const json = async (res: Response): Promise<any> => res.json();

/** The `data` of each server-sent event, checked against the stream schema. */
async function events(res: Response) {
  expect(res.status).toBe(200);
  const body = await res.text();
  return body
    .split("\n")
    .filter((l) => l.startsWith("data: "))
    .map((l) => EpicDraftStreamEvent.parse(JSON.parse(l.slice(6))));
}
const resultOf = (evs: EpicDraftStreamEvent[]) => {
  const last = evs.at(-1);
  if (last?.type !== "result") throw new Error(`no result: ${JSON.stringify(last)}`);
  return last.result;
};

describe("direct epic drafts (AI-527)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenChatOn_WhenAndyDrafts_ThenTheReplyStreamsAndTheDraftWaitsInPlace", async () => {
    const s = await setup();
    expect((await s.view()).direct).toEqual({ on: true });

    const evs = await s.startDraft();

    expect(evs.filter((e) => e.type === "text").map((e) => e.text)).toEqual([
      "Two tickets, ",
      "form first.",
    ]);
    const result = resultOf(evs);
    expect(result.kind).toBe("done");
    const { breakdown } = await s.view();
    expect(breakdown).toMatchObject({ status: "proposed" });
    expect(breakdown.proposal.tickets.map((t: { title: string }) => t.title)).toEqual([
      "Log a run",
      "List runs",
    ]);
    // The turn ran on the epic, so its panel sees it, and nothing went to GitHub Actions.
    const runs = await s.runs.listForTicket(s.project.id, s.epic.id);
    expect(runs).toMatchObject([{ step: "epic-chat", status: "succeeded" }]);
    expect(s.host.workflowRuns.size).toBe(0);
    const sent = s.model.calls[0]!.messages[0]!.content;
    expect(sent).toContain("Goals: log runs.");
    expect(sent).toContain('"lastDraft":null');
  });

  it("GivenAWaitingDraft_WhenSentBackAndRedrafted_ThenTheTurnReadsTheNoteAndTheLastDraft", async () => {
    const s = await setup();
    await s.startDraft();
    expect((await s.decide({ decision: "rejected", reason: "Add a delete ticket" })).status).toBe(
      200,
    );
    s.model.answer = {
      chunks: ["Added delete."],
      usage,
      toolInput: draft(["Log", "List", "Delete"]),
    };

    const result = resultOf(await s.startDraft());

    expect(result.kind).toBe("done");
    const sent = s.model.calls[1]!.messages[0]!.content;
    expect(sent).toContain('"sentBackNote":"Add a delete ticket"');
    expect(sent).toContain('"title":"Log a run"');
    const { breakdown } = await s.view();
    expect(breakdown.status).toBe("proposed");
    expect(breakdown.proposal.tickets).toHaveLength(3);
  });

  it("GivenADraftThatFailsItsCheck_WhenDrafted_ThenFailedWithTheReasonAndNothingStored", async () => {
    const s = await setup();
    s.model.answer = { chunks: ["Here."], usage, toolInput: { summary: "x", tickets: [] } };

    const result = resultOf(await s.startDraft());

    expect(result).toMatchObject({ kind: "failed" });
    expect(result.kind === "failed" && result.reason).toContain("failed its check");
    expect((await s.view()).breakdown).toBeNull();
  });

  it("GivenChatOff_WhenAndyDrafts_ThenAPlanEpicAgentTaskStartsAndTheResultSaysWhy", async () => {
    const s = await setup({ on: false });
    expect((await s.view()).direct.on).toBe(false);

    const result = resultOf(await s.startDraft());

    expect(result).toMatchObject({ kind: "task" });
    const [run] = await s.runs.listActive(s.project.id);
    expect(run).toMatchObject({ ticketId: s.epic.id, step: "plan-epic" });
    expect(s.model.calls).toHaveLength(0);
  });

  it("GivenADraftInFlight_WhenDraftedAgain_ThenRefusedAsPlainHttp", async () => {
    const s = await setup({ on: false });
    await s.startDraft();

    const res = await s.call(`${s.base}/draft`, { method: "POST" });

    expect(res.status).toBe(409);
    expect((await json(res)).error).toContain("already being drafted");
  });

  it("GivenAnotherStepsChatTurnRunning_WhenDrafted_ThenTheStreamEndsInAnErrorAndNothingIsStored", async () => {
    const s = await setup();
    await s.runs.create({
      projectId: s.project.id,
      ticketId: null,
      step: "refine-chat",
      route: { harness: "direct", provider: "claude-api", model: "claude-opus-5-5" },
      tier: "strong",
      deadline: new Date(Date.now() + 600_000).toISOString(),
      prompt: null,
      maxTurns: 1,
    });

    const evs = await s.startDraft();

    expect(evs.at(-1)).toEqual({
      type: "error",
      error: "a chat turn is already running for this project",
    });
    expect((await s.view()).breakdown).toBeNull();
  });

  it("GivenChatOn_WhenMcpStartsAndRejects_ThenBothDraftDirectly", async () => {
    const s = await setup();

    const started = await s.mcp("start_epic_breakdown", { ticket: s.epic.key });
    expect(started.isError).toBe(false);
    expect(JSON.parse(started.text).kind).toBe("done");

    s.model.answer = { chunks: ["Shorter."], usage, toolInput: draft(["Log a run"]) };
    const rejected = await s.mcp("reject_epic_breakdown", {
      ticket: s.epic.key,
      reason: "One ticket is enough",
    });
    expect(rejected.isError).toBe(false);
    expect(JSON.parse(rejected.text)).toMatchObject({
      breakdown: { status: "rejected" },
      redraft: { kind: "done" },
    });
    const { breakdown } = await s.view();
    expect(breakdown.proposal.tickets).toHaveLength(1);
    expect(s.host.workflowRuns.size).toBe(0);
  });

  it("GivenARequiredQuestion_WhenAndyAnswersIt_ThenTheRedraftRunsDirectlyWithTheAnswer", async () => {
    const s = await setup();
    s.model.answer = { chunks: ["One question."], usage, toolInput: draft(["Log"], [question]) };
    await s.startDraft();
    const [asked] = await s.tracker.listQuestions({ ticketId: s.epic.id, status: "open" });
    s.model.answer = { chunks: ["Miles it is."], usage, toolInput: draft(["Log in miles"]) };

    const res = await s.call(`/api/questions/${asked!.id}/answer`, {
      method: "POST",
      body: JSON.stringify({ answer: "Miles" }),
    });

    expect(res.status).toBe(200);
    expect(s.model.calls).toHaveLength(2);
    expect(s.model.calls[1]!.messages[0]!.content).toContain("Miles");
    const { breakdown } = await s.view();
    expect(breakdown.proposal.tickets[0].title).toBe("Log in miles");
  });

  it("GivenTheDraftTools_ThenTheyGetTheChatDeadline", () => {
    const call = (name: string) => ({ method: "tools/call", params: { name, arguments: {} } });
    expect(runsChatTurn(call("start_epic_breakdown"))).toBe(true);
    expect(runsChatTurn(call("reject_epic_breakdown"))).toBe(true);
    expect(runsChatTurn(call("answer_question"))).toBe(true);
    expect(runsChatTurn(call("approve_epic_breakdown"))).toBe(false);
  });
});
