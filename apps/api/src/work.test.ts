import { InMemoryOAuthGrantStore, InMemoryRunStore, InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { parseAllowList, type TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

const PUBLIC_URL = "https://control-plane.example.run.app";
const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

type Body = {
  view: string;
  counts: Record<string, number>;
  needsYou: { tickets: number; stale: number; toPickWorker: number };
  truncated: boolean;
  projects: { key: string; count: number; tickets: { key: string; blockers: string[] }[] }[];
};

describe("work across projects (AI-198)", () => {
  let app: ReturnType<typeof createApp>;
  let tracker: InMemoryWorkTracker;
  let call: Awaited<ReturnType<typeof mcpCaller>>;

  beforeEach(async () => {
    tracker = new InMemoryWorkTracker();
    const grants = new InMemoryOAuthGrantStore();
    app = createApp({
      projectAccess: ownerOnlyAccess(),
      verifier,
      allowedEmails: parseAllowList("andy@example.com"),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
    });
    call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
    await tracker.createProject({ name: "Ops", key: "OPS" });
    await tracker.createProject({ name: "AI", key: "AI" });
    const asked = await tracker.createTicket("ai", { title: "Asked" }, "andy");
    await tracker.askQuestion("ai", asked.id, { text: "Which?" }, "andy");
    await tracker.createTicket("ai", { title: "Waits", blockedBy: [asked.key] }, "andy");
    const flagged = await tracker.createTicket("ops", { title: "Flagged" }, "andy");
    await tracker.updateTicket(
      "ops",
      flagged.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "system",
    );
    const done = await tracker.createTicket("ops", { title: "Done" }, "andy");
    await tracker.updateTicket(
      "ops",
      done.id,
      {
        stage: { to: "done", forced: true, reason: null },
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "todo",
            note: "Test flag.",
            at: "2026-01-01T00:00:00.000Z",
          },
        },
      },
      "andy",
    );
  });

  const get = async (path: string) => {
    const res = await app.request(path, { headers: { authorization: "Bearer andy" } });
    return { status: res.status, body: (await res.json()) as Body };
  };

  it("GivenTwoProjects_WhenNeedsMeIsRead_ThenOpenTicketsAreGroupedByProjectKey", async () => {
    const { status, body } = await get("/api/work?view=needs-me");

    expect(status).toBe(200);
    expect(body.projects.map((p) => [p.key, p.tickets.map((t) => t.key)])).toEqual([
      ["AI", ["AI-1"]],
      ["OPS", ["OPS-1"]],
    ]);
    expect(body.counts["needs-me"]).toBe(2);
    expect(body.truncated).toBe(false);
  });

  const NO_ROUTINE = {
    not_ready: 0,
    could_not_start: 0,
    unowned_prs: 0,
    conflicts: 0,
    merge_failed: 0,
    to_done: 0,
    leftovers: 0,
    config_proposals: 0,
    epics_to_break_down: 0,
    github_limit: 0,
    stale: 0,
  };

  it("GivenTwoQuestionsAStaleTicketAndAWorkerToPick_WhenCounted_ThenTheChipTheInboxAndStatusAgree", async () => {
    // AI-347: OPS-2 is Done with an open question (stale); AI-1 gets a second question; PK-1 only
    // waits for a worker to be picked, so the chip names it but the header doesn't count it.
    const [asked] = await tracker.listTickets("ai");
    await tracker.askQuestion("ai", asked!.id, { text: "And which colour?" }, "andy");
    const [, done] = await tracker.listTickets("ops");
    await tracker.askQuestion("ops", done!.id, { text: "Still needed?" }, "andy");
    const pick = await tracker.createProject({ name: "Pick", key: "PK" });
    await tracker.updateProject(pick.id, { defaultWorker: "ask" });
    await tracker.createTicket(pick.id, { title: "Who builds it?" }, "andy");

    const { body } = await get("/api/work?view=needs-me");
    const work = await call("list_work", { view: "needs-me" });
    const inbox = await call("list_needs_me");
    const status = await call("status");

    expect(body.needsYou).toEqual({ tickets: 3, stale: 1, toPickWorker: 1 });
    expect(work.data.needsYou).toEqual(body.needsYou);
    expect(inbox.data.counts).toEqual({
      total: 3,
      tickets: 3,
      stale: 1,
      decisions: 0,
      alerts: 0,
      reviews: 0,
      merges: 0,
      configProposals: 0,
      epicsToBreakDown: 0,
      sectionProposals: 0,
      blockers: 0,
      // AI-683: per kind of ask; the stale card is in none.
      byGroup: { critical: 0, merge: 0, decide: 1, act: 1, security: 0, failed: 0, platform: 0 },
      byProject: { ai: 1, ops: 2 },
      byProjectGroup: {
        ai: { critical: 0, merge: 0, decide: 1, act: 0, security: 0, failed: 0, platform: 0 },
        ops: { critical: 0, merge: 0, decide: 0, act: 1, security: 0, failed: 0, platform: 0 },
      },
      // AI-923: the stale card is the one routine row.
      byRoutine: { ...NO_ROUTINE, stale: 1 },
      byProjectRoutine: { ops: { ...NO_ROUTINE, stale: 1 } },
    });
    expect(status.data.needsYou).toMatchObject({ tickets: 3, stale: 1 });
  });

  it("GivenAProjectFilter_WhenBlockedIsRead_ThenOnlyThatProjectsBlockedTicketsComeBack", async () => {
    const { body } = await get("/api/work?view=blocked&project=ai");

    expect(body.projects).toEqual([
      expect.objectContaining({
        key: "AI",
        count: 1,
        tickets: [expect.objectContaining({ key: "AI-2", blockers: ["AI-1"] })],
      }),
    ]);
  });

  it.each(["/api/work", "/api/work?view=everything", "/api/work?view=mine&project=AI!"])(
    "GivenTheBadQuery %s_WhenRead_Then400",
    async (path) => {
      expect((await get(path)).status).toBe(400);
    },
  );

  it("GivenAnUnknownProject_WhenRead_Then404", async () => {
    expect((await get("/api/work?view=mine&project=nope")).status).toBe(404);
  });

  it("GivenAView_WhenListWorkIsCalled_ThenItReturnsTheTicketsTheRouteReturns", async () => {
    const { body } = await get("/api/work?view=needs-me");

    const result = await call("list_work", { view: "needs-me" });

    expect(result.isError).toBe(false);
    expect(
      result.data.projects.map((p: { key: string; tickets: { key: string }[] }) => [
        p.key,
        p.tickets.map((t) => t.key),
      ]),
    ).toEqual(body.projects.map((p) => [p.key, p.tickets.map((t) => t.key)]));
    expect(result.data.counts).toEqual(body.counts);
  });

  it("GivenIdeas_WhenCanPickAndNewAreListedAndTheBoardRead_ThenTheyMatchTheWebRules", async () => {
    // AI-986: AI-1 has a question and AI-2 is blocked by it; only a plain idea can be picked.
    await tracker.createTicket("ai", { title: "Plain idea" }, "andy");

    const canPick = await call("list_work", { view: "can-pick", project: "ai" });
    const fresh = await call("list_work", { view: "new", project: "ai" });
    const board = await call("board", { project: "AI", stage: "backlog" });

    expect(canPick.data.projects[0].tickets.map((t: { key: string }) => t.key)).toEqual(["AI-3"]);
    expect(fresh.data.counts.new).toBe(fresh.data.projects[0].count);
    expect(fresh.data.projects[0].count).toBe(3);
    const refine = Object.fromEntries(
      board.data.lanes[0].tickets.map((t: { key: string; refine: string }) => [t.key, t.refine]),
    );
    expect(refine).toEqual({ "AI-1": "needs-you", "AI-2": "not-refined", "AI-3": "not-refined" });
  });

  it("GivenAProjectKey_WhenListWorkIsCalled_ThenOnlyThatProjectIsListed", async () => {
    const result = await call("list_work", { view: "blocked", project: "ai" });

    expect(result.data.projects).toEqual([
      expect.objectContaining({
        key: "AI",
        tickets: [expect.objectContaining({ key: "AI-2", blockers: ["AI-1"] })],
      }),
    ]);
  });

  it("GivenADoneTicketToday_WhenNowIsRead_ThenTheRouteAndMcpListItAsShipped", async () => {
    const since = new Date(Date.now() - 60 * 60_000).toISOString();
    const res = await app.request(`/api/now?since=${encodeURIComponent(since)}`, {
      headers: { authorization: "Bearer andy" },
    });
    const body = (await res.json()) as {
      counts: Record<string, number>;
      shipped: { ticketKey: string; stage: string }[];
    };

    expect(res.status).toBe(200);
    expect(body.shipped.map((t) => [t.ticketKey, t.stage])).toEqual([["OPS-2", "done"]]);
    expect(body.counts).toEqual({ running: 0, stuck: 0, shipped: 1 });
    const now = await call("now", { since });
    expect(now.isError, JSON.stringify(now)).toBe(false);
    expect(now.data.shipped).toEqual(body.shipped);
    expect((await get("/api/work?view=mine")).body).toMatchObject({ running: 0 });
  });

  it.each(["/api/now?since=yesterday", "/api/now?project=AI!"])(
    "GivenTheBadNowQuery %s_WhenRead_Then400",
    async (path) => {
      expect((await get(path)).status).toBe(400);
    },
  );
});
