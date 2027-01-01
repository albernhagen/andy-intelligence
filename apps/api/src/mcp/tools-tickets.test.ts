import {
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewTicket,
  type Ticket,
} from "@andy/contracts";
import {
  CHECK_LINE,
  TicketService,
  inboxCards,
  inboxDecisions,
  needsYouAdvice,
  ticketStatusLine,
} from "@andy/domain";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { parseAllowList, type TokenVerifier } from "../auth";
import { ClientMetadataResolver } from "./client-metadata";
import type { ToolDeps } from "./tool-deps";
import { registerTicketTools } from "./tools-tickets";
import { hashToken, newToken } from "./tokens";
import { ownerOnlyAccess } from "../project-access";

const PUBLIC_URL = "https://control-plane.example.run.app";
const RESOURCE = `${PUBLIC_URL}/mcp`;

const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

const story = (title: string): NewTicket => ({
  type: "feature",
  title,
  body: "Andy can't see tickets.",
  acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
  size: "S",
  sizeReason: "one screen",
});

async function setup(milestones = new InMemoryMilestoneStore()) {
  const tracker = new InMemoryWorkTracker();
  const runs = new InMemoryRunStore();
  const grants = new InMemoryOAuthGrantStore();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker,
    runs,
    milestones,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
  });
  const token = newToken();
  await grants.put(hashToken(token), {
    kind: "access",
    clientId: "https://claude.ai/oauth/mcp-client-metadata",
    email: "andy@example.com",
    uid: "andy",
    resource: RESOURCE,
    scope: "",
    redirectUri: null,
    codeChallenge: null,
    expiresAt: "2999-01-01T00:00:00.000Z",
  });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(RESOURCE), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: async (input, init) =>
        app.fetch(input instanceof Request ? input : new Request(input, init)),
    }),
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read the JSON freely
    return { isError: result.isError === true, text, data: result.structuredContent as any };
  };
  const rest = (path: string, init: RequestInit = {}) =>
    app.request(path, {
      ...init,
      headers: { authorization: "Bearer andy", "content-type": "application/json" },
    });
  await tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await tracker.createProject({ name: "Ops", key: "OPS" });
  return { tracker, service: new TicketService(tracker), call, rest };
}

describe("the inbox from any harness (real path)", () => {
  it("GivenOpenQuestions_WhenListedAndAnswered_ThenOrderAndStatusLineMatchTheDomainFunctions", async () => {
    const ctx = await setup();
    // AI-1 still needs refining; AI-2 is blocked only by its question, so answering readies it.
    const vague = await ctx.service.create("ai", { title: "Vague" }, "andy");
    const near = await ctx.service.create("ai", story("Near ready"), "andy");
    await ctx.service.ask("ai", vague.id, { text: "What is it?" }, "agent:r1");
    const q2 = await ctx.service.ask(
      "ai",
      near.id,
      { text: "Which board?", options: ["Kanban"], suggestedAnswer: "Kanban" },
      "agent:r1",
    );

    const listed = await ctx.call("list_needs_me");
    const expected = inboxCards(await ctx.service.needsYou());
    const keys = [...expected.active, ...expected.stale].map((c) => c.ticket?.key);
    expect(keys).toEqual(["AI-2", "AI-1"]);
    expect(listed.data.cards.map((c: { ticket: Ticket }) => c.ticket.key)).toEqual(keys);
    expect(listed.data.questions.map((q: { ticket: string }) => q.ticket)).toEqual(keys);
    // AI-1052: the inbox's ranked decisions, in the order the inbox page ranks the same rows,
    // each with its id and rows; no summary lines.
    const inbox = await ctx.service.needsYou();
    const ranked = inboxDecisions({
      inbox,
      blockers: [],
      merges: [],
      breakdowns: [],
      alertGroups: [],
      alertProblems: [],
      reviews: [],
      waitingBehind: inbox.waitingBehind,
    });
    expect(listed.data.summary).toBeUndefined();
    expect(listed.data.decisions.more).toBe(0);
    expect(listed.data.decisions.shown.map((d: { id: string }) => d.id)).toEqual(
      ranked.shown.map((d) => d.id),
    );
    expect(listed.data.decisions.shown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: `row:${vague.id}`, label: "AI-1", rowIds: [vague.id] }),
        // AI-1053: AI-2's one question has a recommended option, so Take recommended settles it.
        expect.objectContaining({
          id: "questions",
          doAll: "questions",
          count: 1,
          rowIds: [near.id],
        }),
      ]),
    );
    expect(listed.data.cards[0]).toMatchObject({
      stale: false,
      statusLine: { text: "Waiting for you: 1 question", tone: "attention" },
      questions: [{ id: q2.id, options: ["Kanban"], suggestedAnswer: "Kanban" }],
    });

    const needsYou = (await (await ctx.rest("/api/needs-you")).json()) as {
      questions: { ticketId: string }[];
    };
    expect(needsYou.questions.map((q) => q.ticketId)).toEqual([near.id, vague.id]);

    const answered = await ctx.call("answer_question", { questionId: q2.id, answer: "Kanban" });
    expect(answered.data.ticket).toMatchObject({ key: "AI-2", dorStatus: "met" });

    const status = await ctx.call("status", { ticket: "AI-2" });
    const ticket = (await ctx.tracker.getTicket("ai", near.id))!;
    const line = ticketStatusLine(
      ticket,
      {
        tickets: await ctx.tracker.listTickets("ai"),
        runs: [],
        events: await ctx.tracker.listEvents("ai", near.id),
        openQuestions: 0,
      },
      new Date(),
    );
    expect(status.data.statusLine).toEqual(line);
    expect(status.data).toHaveProperty("cost");
  });
});

// AI-444 (ADR-0177): the same reason and next step as the ticket page and the inbox row.
describe("why a failed task needs you", () => {
  it("GivenAFailedTaskFlaggedATicket_WhenStatusAndTheInboxAreRead_ThenBothCarryTheReasonAndNextStep", async () => {
    const ctx = await setup();
    const t = await ctx.service.create("ai", story("Board"), "andy");
    await ctx.tracker.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "platform_failed",
            step: "build",
            runId: "run-1",
            reason: "The sandbox check failed, so the agent did not run",
            logUrl: "https://github.com/o/r/actions/runs/1",
            at: "2026-12-01T05:00:00.000Z",
          },
        },
      },
      "system",
    );
    const advice = needsYouAdvice((await ctx.tracker.getTicket("ai", t.id))!);
    expect(advice).toMatchObject({ platform: true, runId: "run-1" });
    // AI-505: where it is settled rides along; no PR is linked, so only the task's log.
    // AI-533: so does the web box's primary action; AI-952: a platform failure gets it fixed.
    const withLinks = {
      ...advice,
      action: { kind: "platform_fix", label: "Have the platform fix it" },
      links: [{ label: "Task log", url: "https://github.com/o/r/actions/runs/1" }],
    };

    const status = await ctx.call("status", { ticket: "AI-1" });
    expect(status.data.needsYou).toEqual(withLinks);
    expect(status.data.statusLine.text).toBe(
      "Waiting for you: the platform failed before the build agent ran: The sandbox check failed, so the agent did not run",
    );
    const listed = await ctx.call("list_needs_me");
    expect(listed.data.cards[0].needsYou).toEqual(withLinks);
    // AI-683: the platform's fault is listed under Platform problems, below Andy's quick asks.
    expect(listed.data.cards[0].group).toBe("platform");
    expect(listed.data.counts.byGroup.platform).toBe(1);

    // AI-952: fix_platform files a fix in AI and takes the ticket out of Needs-you.
    const fixed = await ctx.call("fix_platform", { ticket: "AI-1" });
    expect(fixed.data.fix).toMatch(/^AI-\d+$/);
    expect((await ctx.call("status", { ticket: "AI-1" })).data.needsYou).toBeNull();

    // A caller can't set the reason: the PATCH route and edit_ticket leave the field out.
    const patched = await ctx.rest(`/api/projects/ai/tickets/${t.id}`, {
      method: "PATCH",
      body: JSON.stringify({ needsAttention: false }),
    });
    expect(patched.status).toBe(200);
    expect((await ctx.call("status", { ticket: "AI-1" })).data.needsYou).toBeNull();
  });
});

// AI-533: status returns the web box's primary action, reading the PR for a cause on the PR.
// AI-1058: one platform change failing in two projects is one card, as the inbox shows it.
describe("list_needs_me rollout rows", () => {
  it("GivenOneRolloutFailingInTwoProjects_WhenListed_ThenOneCardNamesEachProject", async () => {
    const ctx = await setup();
    const title = "Platform GitHub settings not applied";
    for (const projectId of ["ai", "ops"]) {
      const t = await ctx.service.create(projectId, { ...story(title), title }, "andy");
      await ctx.tracker.updateTicket(
        projectId,
        t.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: {
              kind: "system",
              cause: "todo",
              note: "The App couldn't apply the settings.",
              at: "2026-12-05T00:00:00.000Z",
            },
          },
        },
        "system",
      );
    }
    const listed = await ctx.call("list_needs_me");
    expect(listed.data.cards).toHaveLength(1);
    expect(listed.data.cards[0].rollout).toMatchObject({
      kind: "version",
      title,
      projects: [
        { projectId: "ai", ticket: "AI-1" },
        { projectId: "ops", ticket: "OPS-1" },
      ],
    });
    expect(listed.data.counts.total).toBe(1);
    expect(listed.data.counts.byProject).toEqual({ ai: 1, ops: 1 });
  });
});

// AI-1511: a project's hand checks are one card, as the inbox shows them; one that blocks is its own.
describe("list_needs_me hand checks", () => {
  it("GivenThreeHandChecksOneBlocking_WhenListed_ThenOneCardListsTwoStepsAndCountsOnce", async () => {
    const ctx = await setup();
    const filed = [];
    for (const n of [1, 2, 3]) {
      const at = "2026-12-31T00:00:00.000Z";
      const needsYouReason = { kind: "system", cause: "todo", note: `Step ${n}`, at } as const;
      const check = { title: `Try ${n}`, body: CHECK_LINE, needsAttention: true, needsYouReason };
      filed.push(await ctx.tracker.createTicket("ai", check, "system"));
    }
    const blocking = filed[1]!;
    await ctx.tracker.createTicket(
      "ai",
      { title: "Waits for it", blockedBy: [blocking.key] },
      "andy",
    );
    const { data } = await ctx.call("list_needs_me");
    expect(data.cards).toHaveLength(2);
    const [row] = data.cards.filter((c: { handChecks?: unknown }) => c.handChecks);
    expect(row.handChecks).toEqual({
      title: "2 things to try",
      steps: [
        { ticket: filed[0]!.key, title: "Try 1", step: "Step 1" },
        { ticket: filed[2]!.key, title: "Try 3", step: "Step 3" },
      ],
    });
    expect(data.counts).toMatchObject({ total: 2, tickets: 2, byProject: { ai: 2 } });
    expect(data.decisions.shown.map((d: { text: string }) => d.text).sort()).toEqual([
      "2 things to try",
      "Try 2",
    ]);
  });
});

describe("the Needs-you action over MCP", () => {
  it("GivenAHeldMergeWithALinkedPr_WhenStatusIsRead_ThenTheActionOpensThePr", async () => {
    const ctx = await setup();
    await ctx.tracker.createProject({ name: "Merges", key: "MRG", repos: ["o/r"] });
    const t = await ctx.service.create("mrg", story("Board"), "andy");
    const url = "https://github.com/o/r/pull/7";
    await ctx.tracker.linkPullRequest("mrg", t.id, { number: 7, url, state: "open" }, "agent");
    await ctx.tracker.updateTicket(
      "mrg",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "merge_hold",
            note: "n",
            at: "2026-12-05T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    const status = await ctx.call("status", { ticket: "MRG-1" });
    expect(status.data.needsYou.action).toEqual({ kind: "link", label: "Open PR #7", url });
  });

  // AI-1000: a held question the refine chat can't settle; accept_assumption settles it.
  it("GivenOnlyAHeldQuestionKeepsItFromReady_WhenStatusIsRead_ThenTheActionAcceptsIt", async () => {
    const ctx = await setup();
    const t = await ctx.service.create("ai", story("Board"), "andy");
    const at = "2026-12-20T00:00:00.000Z";
    await ctx.tracker.updateTicket(
      "ai",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: { kind: "system", cause: "not_ready", note: "n", at },
          dorStatus: "not_met",
          refineAssumptions: [
            {
              id: "r1-a1",
              text: "Guard: refuse.",
              question: "Refuse, or read the config?",
              options: [],
              cost: "direction",
              confidence: "unsure",
              demotedBy: "daily_cap",
              runId: "r1",
              status: "assumed",
              questionId: null,
              answeredAt: null,
              settledBy: null,
              createdAt: at,
              context: null,
              choices: [],
              recommendation: { answer: "Refuse", reason: "No credential." },
            },
          ],
        },
      },
      "system",
    );
    const status = await ctx.call("status", { ticket: "AI-1" });
    expect(status.data.needsYou.action).toEqual({
      kind: "accept_assumption",
      label: "Accept the recommendation",
      assumptionId: "r1-a1",
    });
    expect(status.data.needsYou.held).toEqual([
      { id: "r1-a1", question: "Refuse, or read the config?", recommendation: "Refuse" },
    ]);
    await ctx.call("accept_assumption", { ticket: "AI-1", assumptionId: "r1-a1" });
    expect((await ctx.call("status", { ticket: "AI-1" })).data.needsYou).toBeNull();
  });
});

// AI-291: parity with PATCH /api/projects/{id}/tickets/{id} for the flag and the scores.
describe("edit_ticket: needs-attention, risk, confidence and impacts", () => {
  const scores = {
    needsAttention: true,
    risk: "high",
    riskReason: "Touches the merge gate.",
    confidence: "low",
    confidenceReason: "No test covers the webhook path.",
    productImpact: "medium",
    productImpactReason: "Changes the board label.",
    architectureImpact: "high",
    architectureImpactReason: "Adds fields to the ticket.",
  };
  const picked = (t: Record<string, unknown>) => ({
    needsAttention: t.needsAttention,
    risk: t.risk,
    riskReason: t.riskReason,
    confidence: t.confidence,
    confidenceReason: t.confidenceReason,
    productImpact: t.productImpact,
    productImpactReason: t.productImpactReason,
    architectureImpact: t.architectureImpact,
    architectureImpactReason: t.architectureImpactReason,
  });

  it("GivenTwoTickets_WhenOneIsEditedOverMcpAndOneOverRest_ThenTheSameFlagAndScoresAreStored", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", story("A"), "andy");
    const b = await ctx.service.create("ai", story("B"), "andy");

    const tool = await ctx.call("edit_ticket", { ticket: a.key, ...scores });
    const route = await ctx.rest(`/api/projects/ai/tickets/${b.id}`, {
      method: "PATCH",
      body: JSON.stringify(scores),
    });

    expect(tool.isError).toBe(false);
    expect(route.status).toBe(200);
    const storedA = (await ctx.tracker.getTicket("ai", a.id))!;
    const storedB = (await ctx.tracker.getTicket("ai", b.id))!;
    expect(picked(storedA)).toEqual(scores);
    expect(picked(storedA)).toEqual(picked(storedB));
  });

  it("GivenScores_WhenOnlyTheTitleIsEdited_ThenTheScoresStay", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", story("A"), "andy");
    await ctx.call("edit_ticket", { ticket: a.key, ...scores });
    await ctx.call("edit_ticket", { ticket: a.key, title: "A, renamed" });
    expect(picked((await ctx.tracker.getTicket("ai", a.id))!)).toEqual(scores);
  });

  it.each([
    ["a risk that isn't a level", { risk: "extreme" }],
    ["an empty reason", { riskReason: "   " }],
    ["a reason over 300 characters", { confidenceReason: "x".repeat(301) }],
    ["an impact that isn't a level", { productImpact: "huge" }],
  ])("GivenAValueThatIs%s_WhenEdited_ThenBothRefuseAndNothingChanges", async (_, bad) => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", story("A"), "andy");
    const tool = await ctx.call("edit_ticket", { ticket: a.key, ...bad });
    const route = await ctx.rest(`/api/projects/ai/tickets/${a.id}`, {
      method: "PATCH",
      body: JSON.stringify(bad),
    });
    expect(tool.isError).toBe(true);
    expect(route.status).toBe(400);
    const field = Object.keys(bad)[0]!;
    expect(tool.text).toContain(field);
    expect(JSON.stringify(await route.json())).toContain(field);
    expect(picked((await ctx.tracker.getTicket("ai", a.id))!)).toMatchObject({
      risk: null,
      riskReason: null,
      confidenceReason: null,
    });
  });
});

describe("edit_ticket", () => {
  it("GivenFields_WhenEdited_ThenOnlyThoseChangeAndDorIsRechecked", async () => {
    const ctx = await setup();
    const t = await ctx.service.create("ai", { title: "Old" }, "andy");
    const res = await ctx.call("edit_ticket", {
      ticket: t.key,
      ...story("New"),
    });
    expect(res.isError).toBe(false);
    expect(res.data.ticket).toMatchObject({ title: "New", dorStatus: "met" });
    expect((await ctx.tracker.getTicket("ai", t.id))?.size).toBe("S");
  });

  it("GivenBlockerKeysInAnyProject_WhenEdited_ThenStoredAsKeysAndUnknownOnesNotFound", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const b = await ctx.service.create("ai", { title: "B" }, "andy");
    const ops = await ctx.service.create("ops", { title: "O" }, "andy");
    await ctx.call("edit_ticket", { ticket: a.key, blockedBy: [b.key, ops.key] });
    expect((await ctx.tracker.getTicket("ai", a.id))?.blockedBy).toEqual(["AI-2", "OPS-1"]);

    for (const key of ["OPS-9", "NOPE-1"]) {
      const res = await ctx.call("edit_ticket", { ticket: a.key, blockedBy: [key] });
      expect(res).toMatchObject({ isError: true });
      expect(res.text).toMatch(/not found/);
    }
    const patched = await ctx.rest(`/api/projects/ai/tickets/${a.id}`, {
      method: "PATCH",
      body: JSON.stringify({ blockedBy: ["OPS-9"] }),
    });
    expect(patched.status).toBe(404);
    expect((await ctx.tracker.getTicket("ai", a.id))?.blockedBy).toEqual(["AI-2", "OPS-1"]);
  });

  it("GivenACrossProjectCycle_WhenEdited_ThenRefused", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const ops = await ctx.service.create("ops", { title: "O" }, "andy");
    await ctx.call("edit_ticket", { ticket: ops.key, blockedBy: [a.key] });
    const res = await ctx.call("edit_ticket", { ticket: a.key, blockedBy: [ops.key] });
    expect(res).toMatchObject({ isError: true, text: "OPS-1 is already waiting on AI-1" });
  });

  it("GivenABlockerCycle_WhenEdited_ThenRefusedOverMcpAndRest", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const b = await ctx.service.create("ai", { title: "B" }, "andy");
    await ctx.call("edit_ticket", { ticket: a.key, blockedBy: [b.key] });

    const res = await ctx.call("edit_ticket", { ticket: b.key, blockedBy: [a.key] });
    expect(res).toMatchObject({ isError: true, text: "AI-1 is already waiting on AI-2" });
    const patched = await ctx.rest(`/api/projects/ai/tickets/${b.id}`, {
      method: "PATCH",
      body: JSON.stringify({ blockedBy: [a.id] }),
    });
    expect(patched.status).toBe(422);
    expect((await ctx.tracker.getTicket("ai", b.id))?.blockedBy).toEqual([]);
  });

  it("GivenATicket_WhenTheUrgentMarkIsSetReadAndCleared_ThenStatusShowsEachStateAndHistoryRecordsWho", async () => {
    // AI-1150: no new tool; edit_ticket sets and clears the mark, status reads it.
    const ctx = await setup();
    const t = await ctx.service.create("ai", { title: "A" }, "andy");

    expect((await ctx.call("edit_ticket", { ticket: t.key, urgent: true })).isError).toBe(false);
    expect((await ctx.call("status", { ticket: t.key })).data.ticket.urgent).toBe(true);
    expect((await ctx.call("edit_ticket", { ticket: t.key, urgent: false })).isError).toBe(false);
    expect((await ctx.call("status", { ticket: t.key })).data.ticket.urgent).toBe(false);

    const marks = (await ctx.tracker.listEvents("ai", t.id))
      .filter((e) => e.kind === "fields_changed")
      .map((e) => [e.actor, e.data.diff]);
    expect(marks).toEqual([
      ["user:andy", { urgent: { from: false, to: true } }],
      ["user:andy", { urgent: { from: true, to: false } }],
    ]);
  });

  it("GivenUrgentOnCreate_WhenPostedOverRest_ThenTheTicketIsUrgent", async () => {
    const ctx = await setup();
    const res = await ctx.rest("/api/projects/ai/tickets", {
      method: "POST",
      body: JSON.stringify({ title: "Hotfix", urgent: true }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Ticket).urgent).toBe(true);
  });

  it("GivenNoFieldsOrAStaleTimestamp_WhenEdited_ThenRefused", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    expect((await ctx.call("edit_ticket", { ticket: a.key })).isError).toBe(true);
    const stale = await ctx.call("edit_ticket", {
      ticket: a.key,
      title: "B",
      ifUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    expect(stale.isError).toBe(true);
    expect((await ctx.tracker.getTicket("ai", a.id))?.title).toBe("A");
  });
});

// AI-290: parity with the ticket page's "Ask a question" (POST …/tickets/{id}/questions).
describe("ask_question", () => {
  it("GivenTwoTickets_WhenOneIsAskedOverMcpAndOneOverRest_ThenTheSameQuestionAndFlagAreRecorded", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", story("A"), "andy");
    const b = await ctx.service.create("ai", story("B"), "andy");

    const tool = await ctx.call("ask_question", {
      ticket: a.key,
      text: "Which board first?",
      options: ["AI", "OPS"],
      suggestedAnswer: "AI",
    });
    const route = await ctx.rest(`/api/projects/ai/tickets/${b.id}/questions`, {
      method: "POST",
      body: JSON.stringify({
        text: "Which board first?",
        options: ["AI", "OPS"],
        suggestedAnswer: "AI",
      }),
    });

    expect(tool.isError).toBe(false);
    expect(route.status).toBe(201);
    const fields = (q: Record<string, unknown>) => ({
      text: q.text,
      options: q.options,
      suggestedAnswer: q.suggestedAnswer,
      status: q.status,
      urgency: q.urgency,
      runId: q.runId,
    });
    expect(fields(tool.data.question)).toEqual(
      fields((await route.json()) as Record<string, unknown>),
    );
    expect(tool.data.question).toMatchObject({ status: "open", runId: null });
    for (const id of [a.id, b.id]) {
      const asked = (await ctx.tracker.listEvents("ai", id)).find(
        (e) => e.kind === "question_asked",
      );
      expect(asked?.actor).toBe("user:andy");
      expect(await ctx.tracker.getTicket("ai", id)).toMatchObject({
        needsAttention: true,
        dorStatus: "not_met",
      });
    }
  });

  it("GivenACancelledTicket_WhenAsked_ThenTheToolRefusesWithTheRoutesReason", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", story("A"), "andy");
    await ctx.service.cancel("ai", a.id, "user:andy");

    const tool = await ctx.call("ask_question", { ticket: a.key, text: "Still needed?" });
    const route = await ctx.rest(`/api/projects/ai/tickets/${a.id}/questions`, {
      method: "POST",
      body: JSON.stringify({ text: "Still needed?" }),
    });

    expect(tool.isError).toBe(true);
    expect(route.status).toBe(422);
    expect(tool.text).toContain(((await route.json()) as { error: string }).error);
    expect(await ctx.tracker.listQuestions({ ticketId: a.id })).toEqual([]);
  });

  it("GivenAnUnknownTicket_WhenAsked_ThenNotFound", async () => {
    const ctx = await setup();
    const res = await ctx.call("ask_question", { ticket: "AI-99", text: "Which?" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not found/i);
  });
});

describe("comment_ticket", () => {
  it("GivenABody_WhenCommented_ThenItIsInHistoryAsTheSignedInUser", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const res = await ctx.call("comment_ticket", { ticket: a.key, body: "Looks right" });
    expect(res.data.comment).toMatchObject({
      kind: "comment",
      actor: "user:andy",
      body: "Looks right",
    });
  });

  it("GivenAnUnknownProject_WhenCommented_ThenRefused", async () => {
    const ctx = await setup();
    expect((await ctx.call("comment_ticket", { ticket: "NOPE-1", body: "x" })).isError).toBe(true);
  });
});

describe("set_ticket_parent", () => {
  it("GivenAnEpic_WhenReparentedAndCleared_ThenTheParentFollows", async () => {
    const ctx = await setup();
    const epic = await ctx.service.create("ai", { title: "E", type: "epic" }, "andy");
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    await ctx.call("set_ticket_parent", { ticket: a.key, parent: epic.key });
    expect((await ctx.tracker.getTicket("ai", a.id))?.parentId).toBe(epic.id);
    await ctx.call("set_ticket_parent", { ticket: a.key, parent: null });
    expect((await ctx.tracker.getTicket("ai", a.id))?.parentId).toBeNull();
  });

  it("GivenAnEpicInAnotherProject_WhenReparented_ThenRefusedOverMcpAndRest", async () => {
    const ctx = await setup();
    const epic = await ctx.service.create("ops", { title: "E", type: "epic" }, "andy");
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const res = await ctx.call("set_ticket_parent", { ticket: a.key, parent: epic.key });
    expect(res).toMatchObject({ isError: true, text: "OPS-1 is not in this project" });

    const patched = await ctx.rest(`/api/projects/ai/tickets/${a.id}`, {
      method: "PATCH",
      body: JSON.stringify({ parentId: epic.id }),
    });
    expect(patched.status).toBe(422);
    expect((await ctx.tracker.getTicket("ai", a.id))?.parentId).toBeNull();
  });
});

describe("create_ticket parent (AI-130)", () => {
  it("GivenAnEpicKey_WhenCreatedOverMcp_ThenTheEpicsIdIsStored", async () => {
    const ctx = await setup();
    const epic = await ctx.service.create("ai", { title: "E", type: "epic" }, "andy");
    const res = await ctx.call("create_ticket", { project: "AI", title: "A", parentId: epic.key });
    expect(res.isError).toBe(false);
    const created = (await ctx.tracker.listTickets("ai")).find((t) => t.title === "A");
    expect(created?.parentId).toBe(epic.id);
  });

  it("GivenAMissingOrNonEpicParent_WhenCreatedOverMcpOrRest_ThenRefusedAndNothingCreated", async () => {
    const ctx = await setup();
    const story = await ctx.service.create("ai", { title: "S", type: "feature" }, "andy");
    const missing = await ctx.call("create_ticket", {
      project: "AI",
      title: "A",
      parentId: "AI-9",
    });
    expect(missing).toMatchObject({ isError: true, text: "AI-9 is not in this project" });
    const notEpic = await ctx.rest("/api/projects/ai/tickets", {
      method: "POST",
      body: JSON.stringify({ title: "A", parentId: story.id }),
    });
    expect(notEpic.status).toBe(422);
    expect((await ctx.tracker.listTickets("ai")).map((t) => t.key)).toEqual([story.key]);
  });

  it("GivenAnEpicId_WhenCreatedOverRest_ThenThatIdIsStored", async () => {
    const ctx = await setup();
    const epic = await ctx.service.create("ai", { title: "E", type: "epic" }, "andy");
    const res = await ctx.rest("/api/projects/ai/tickets", {
      method: "POST",
      body: JSON.stringify({ title: "A", parentId: epic.id }),
    });
    expect(res.status).toBe(201);
    expect(((await res.json()) as { parentId: string }).parentId).toBe(epic.id);
  });
});

describe("accept_assumption", () => {
  const held = {
    id: "r1-a1",
    text: "Assume kanban",
    question: "Kanban?",
    options: [],
    cost: "direction",
    confidence: "unsure",
    demotedBy: "daily_cap",
    runId: "r1",
    status: "assumed",
    questionId: null,
    answeredAt: null,
    settledBy: null,
    createdAt: "2026-11-08T00:00:00.000Z",
  };

  /** The ticket tools wired to `actor` directly: the HTTP endpoint only ever passes a user. */
  async function callAs(actor: string, tracker: InMemoryWorkTracker, service: TicketService) {
    const server = new McpServer({ name: "test", version: "1" });
    registerTicketTools(server, { tracker, service, actor, email: "" } as unknown as ToolDeps);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: "test", version: "1" });
    await client.connect(clientSide);
    return async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      const text = (result.content as { type: string; text: string }[])[0]?.text ?? "";
      return { isError: result.isError === true, text };
    };
  }

  it("GivenAHeldGapAndACallerWhoIsNotTheOwner_WhenAccepted_ThenRefusedAndUnchanged", async () => {
    const ctx = await setup();
    const t = await ctx.service.create("ai", { title: "Board" }, "andy");
    await ctx.tracker.updateTicket(
      "ai",
      t.id,
      { fields: { refineAssumptions: [held] as never } },
      "system",
    );

    const call = await callAs("agent:r1", ctx.tracker, ctx.service);
    const res = await call("accept_assumption", { ticket: t.key, assumptionId: "r1-a1" });
    expect(res).toMatchObject({ isError: true, text: "only the owner can accept a held gap" });
    expect((await ctx.tracker.getTicket("ai", t.id))?.refineAssumptions[0]).toMatchObject({
      status: "assumed",
    });
  });

  it("GivenAnUnknownAssumption_WhenAcceptedByTheOwner_ThenRefused", async () => {
    const ctx = await setup();
    const t = await ctx.service.create("ai", { title: "Board" }, "andy");
    const res = await ctx.call("accept_assumption", { ticket: t.key, assumptionId: "nope" });
    expect(res.isError).toBe(true);
  });
});

describe("reorder_ticket", () => {
  it("GivenALane_WhenReordered_ThenTheBoardOrderChanges", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const b = await ctx.service.create("ai", { title: "B" }, "andy");
    const c = await ctx.service.create("ai", { title: "C" }, "andy");
    expect((await ctx.call("reorder_ticket", { ticket: c.key, above: a.key })).isError).toBe(false);
    const order = (await ctx.tracker.listTickets("ai")).map((t) => t.key);
    expect(order).toEqual([c.key, a.key, b.key]);
  });

  it("GivenUpNext_WhenReordered_ThenItsOwnOrderChangesAndRankStays", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy", { upNext: true });
    const b = await ctx.service.create("ai", { title: "B" }, "andy", { upNext: true });
    await ctx.call("reorder_ticket", { ticket: b.key, above: a.key });
    const [movedA, movedB] = await Promise.all([
      ctx.tracker.getTicket("ai", a.id),
      ctx.tracker.getTicket("ai", b.id),
    ]);
    expect(movedB!.upNextRank! < movedA!.upNextRank!).toBe(true);
    expect(movedB!.rank).toBe(b.rank);
  });

  it("GivenABadAnchor_WhenReordered_ThenRefused", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const b = await ctx.service.create("ai", { title: "B" }, "andy");
    const ops = await ctx.service.create("ops", { title: "O" }, "andy");
    const foreign = await ctx.call("reorder_ticket", { ticket: a.key, above: ops.key });
    expect(foreign).toMatchObject({ isError: true, text: "OPS-1 is not in this project" });
    expect((await ctx.call("reorder_ticket", { ticket: a.key })).isError).toBe(true);
    const both = await ctx.call("reorder_ticket", { ticket: a.key, above: b.key, below: b.key });
    expect(both.isError).toBe(true);
  });
});

describe("reads (ADR-0028)", () => {
  it("GivenATicketKey_WhenAToolLooksItUp_ThenOnlyThatTicketIsReadNotTheProject", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", { title: "A" }, "andy");
    const listed = vi.spyOn(ctx.tracker, "listTickets");
    const byKey = vi.spyOn(ctx.tracker, "getTicketByKey");

    expect((await ctx.call("comment_ticket", { ticket: a.key, body: "hi" })).isError).toBe(false);
    expect(byKey).toHaveBeenCalledWith("ai", a.key);
    expect(listed).not.toHaveBeenCalled();
  });

  it("GivenTicketsInSeveralStages_WhenStatusHasNoKey_ThenCountsComeFromCountByStage", async () => {
    const ctx = await setup();
    const a = await ctx.service.create("ai", story("A"), "andy");
    await ctx.service.create("ai", { title: "B" }, "andy");
    await ctx.service.move("ai", a.id, "ready", "andy");
    const counted = vi.spyOn(ctx.tracker, "countByStage");
    const listed = vi.spyOn(ctx.tracker, "listTickets");

    const res = await ctx.call("status");
    const ai = res.data.projects.find((p: { key: string }) => p.key === "AI");
    expect(ai.ticketsByStage).toMatchObject({ backlog: 1, ready: 1, done: 0 });
    expect(counted).toHaveBeenCalledWith("ai");
    expect(counted).toHaveBeenCalledWith("ops");
    // Once per project for each reader of the Needs-you count (AI-539): the inbox and the merges
    // waiting (each from the ticket snapshot in the app, AI-319) and the board behind the epics
    // to break down (the board's cache in the app). No other ticket reads.
    expect(listed.mock.calls.map(([projectId]) => projectId).sort()).toEqual([
      "ai",
      "ai",
      "ai",
      "ops",
      "ops",
      "ops",
    ]);
  });
});

describe("milestone holds in status (AI-306)", () => {
  it("GivenAReadyTicketInAParkedMilestone_WhenStatusIsRead_ThenTheLineSaysWhy", async () => {
    const milestones = new InMemoryMilestoneStore();
    const at = "2026-11-21T12:00:00.000Z";
    await milestones.create({
      ...{ id: "m6", projectId: "ai", name: "M6: Dev to prod", outcome: "Releases reach prod." },
      ...{ order: 6, status: "parked", createdAt: at, updatedAt: at },
    });
    const ctx = await setup(milestones);
    const epic = await ctx.service.create("ai", { title: "Epic", type: "epic" }, "andy");
    // Nothing writes a ticket's milestone until AI-304: M4.34; set it as that write will.
    const stored = (ctx.tracker as unknown as { tickets: Map<string, Ticket> }).tickets;
    stored.get(epic.id)!.milestoneId = "m6";
    const held = await ctx.service.create("ai", { ...story("Held"), parentId: epic.id }, "andy");
    const free = await ctx.service.create("ai", story("Free"), "andy");
    for (const t of [held, free]) {
      await ctx.tracker.updateTicket(
        "ai",
        t.id,
        { stage: { to: "ready", forced: true, reason: null } },
        "andy",
      );
    }

    const status = await ctx.call("status", { ticket: held.key });
    expect(status.data.statusLine.text).toBe("Waiting: Milestone M6: Dev to prod is parked");
    const other = await ctx.call("status", { ticket: free.key });
    expect(other.data.statusLine.text).not.toContain("Milestone");
  });

  it("GivenMilestonesInOrderAndAnEarlierMilestoneNotDone_WhenStatusIsRead_ThenTheLineNamesIt", async () => {
    const milestones = new InMemoryMilestoneStore();
    const at = "2026-11-21T12:00:00.000Z";
    for (const [id, order] of [
      ["m1", 1],
      ["m2", 2],
    ] as const) {
      await milestones.create({
        ...{ id, projectId: "ai", name: `M${order}: Things`, outcome: "Things work." },
        ...{ order, status: "approved", createdAt: at, updatedAt: at },
      });
    }
    const ctx = await setup(milestones);
    await ctx.tracker.updateProject("ai", { milestonesInOrder: true });
    const stored = (ctx.tracker as unknown as { tickets: Map<string, Ticket> }).tickets;
    const first = await ctx.service.create("ai", { title: "First", type: "epic" }, "andy");
    stored.get(first.id)!.milestoneId = "m1";
    const later = await ctx.service.create("ai", { title: "Later", type: "epic" }, "andy");
    stored.get(later.id)!.milestoneId = "m2";
    const held = await ctx.service.create("ai", { ...story("Held"), parentId: later.id }, "andy");
    await ctx.tracker.updateTicket(
      "ai",
      held.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );

    const status = await ctx.call("status", { ticket: held.key });
    expect(status.data.statusLine.text).toBe(
      "Waiting: Milestone M1: Things goes first (milestones in order)",
    );
  });
});

describe("auto-build size hold in status (AI-725)", () => {
  it("GivenALimitOfS_WhenAnMTicketInReadyIsRead_ThenTheHoldShowsOnlyWhileAutoBuildIsOn", async () => {
    const ctx = await setup();
    const big = await ctx.service.create(
      "ai",
      { ...story("Big"), size: "M", sizeReason: "two screens" },
      "andy",
    );
    await ctx.tracker.updateTicket(
      "ai",
      big.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    const line = async () =>
      (await ctx.call("status", { ticket: big.key })).data.statusLine.text as string;

    await ctx.tracker.updateProject("ai", { autoBuildMaxSize: "S", autoBuild: false });
    expect(await line()).not.toContain("auto-build");

    await ctx.tracker.updateProject("ai", { autoBuild: true, buildEnabled: true });
    expect(await line()).toBe(
      "Ready · auto-build skips it: size M is above what auto-build takes (size S only); start it by hand",
    );
  });
});

describe("workflow in status (AI-536)", () => {
  it("GivenAStory_WhenStatusIsRead_ThenItCarriesTheTicketPagesStrip", async () => {
    const ctx = await setup();
    const t = await ctx.service.create("ai", story("Idea"), "andy");
    const status = await ctx.call("status", { ticket: t.key });
    expect(status.data.workflow).toMatchObject({ current: "ideas", actor: "andy" });
    expect(status.data.workflow.action.label).toBe("Move it to Up next");
  });

  it("GivenAWorkflowReadFails_WhenStatusIsRead_ThenStatusStillAnswersWithoutTheStrip", async () => {
    class Failing extends InMemoryMilestoneStore {
      override list(): never {
        throw new Error("milestones down");
      }
    }
    const ctx = await setup(new Failing());
    const epic = await ctx.service.create("ai", { title: "Epic", type: "epic" }, "andy");
    const status = await ctx.call("status", { ticket: epic.key });
    expect(status.isError).toBe(false);
    expect(status.data.ticket.key).toBe(epic.key);
    expect(status.data.workflow).toBeNull();
  });
});

describe("epic waits in status (AI-860)", () => {
  it("GivenAnEpicWithABlockedReadyChild_WhenStatusIsRead_ThenEachChildHasStateAndWait", async () => {
    const ctx = await setup();
    const epic = await ctx.service.create("ai", { title: "Epic", type: "epic" }, "andy");
    const a = await ctx.service.create("ai", { title: "A", parentId: epic.key }, "andy");
    const b = await ctx.service.create("ai", { title: "B", parentId: epic.key }, "andy");
    await ctx.tracker.updateTicket(
      "ai",
      b.id,
      { stage: { to: "ready", forced: true, reason: null } },
      "andy",
    );
    await ctx.call("edit_ticket", { ticket: b.key, blockedBy: [a.key] });
    const status = await ctx.call("status", { ticket: epic.key });
    const children = status.data.epic.children as Array<{
      key: string;
      state: string;
      wait: { reason: string; by: string } | null;
      queue: unknown;
    }>;
    expect(children.find((c) => c.key === a.key)).toMatchObject({ state: "backlog", wait: null });
    expect(children.find((c) => c.key === b.key)).toMatchObject({
      state: "ready",
      wait: { reason: "blocker", by: a.key },
      queue: null,
    });
  });

  it("GivenAMissingEpic_WhenStatusIsRead_ThenNotFoundNamesIt", async () => {
    const ctx = await setup();
    const res = await ctx.call("status", { ticket: "AI-9999" });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res)).toContain("AI-9999");
  });
});
