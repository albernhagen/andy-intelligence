import {
  InMemoryConfigChangeStore,
  InMemoryDashboardDayStore,
  InMemoryDeploymentStore,
  InMemoryStageMoveStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryProjectVersions,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { countReads } from "@andy/contracts/testing";
import { ALL_PROJECTS } from "@andy/domain";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { parseAllowList, type TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-222: Firestore reads grow with project size. Andy's usage alert fired at 25,063 reads in
 * an hour: `status`, board polls and ticket writes read every ticket of a 220-ticket project.
 * These count the documents each path reads, at two project sizes, so a path that reads the
 * whole project again fails.
 */

const PUBLIC_URL = "https://control-plane.example.run.app";
const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

/** A project with `others` filler tickets (half of them archived Done), a story and its blocker. */
async function setup(others: number) {
  const raw = new InMemoryWorkTracker();
  await raw.createProject({ name: "Andy Intelligence", key: "AI" });
  for (let i = 0; i < others; i++) {
    const t = await raw.createTicket("ai", { title: `Filler ${i}`, type: "chore" }, "andy");
    if (i % 2 === 0) {
      await raw.updateTicket(
        "ai",
        t.id,
        { stage: { to: "done", forced: true, reason: null }, fields: { archived: true } },
        "andy",
      );
    }
  }
  const blocker = await raw.createTicket("ai", { title: "Blocker", type: "chore" }, "andy");
  const story = await raw.createTicket(
    "ai",
    { title: "Story", type: "feature", blockedBy: [blocker.key] },
    "andy",
  );
  const tracker = countReads(raw);
  const runs = countReads(new InMemoryRunStore());
  const versions = countReads(new InMemoryProjectVersions());
  const milestones = countReads(new InMemoryMilestoneStore());
  const configChanges = countReads(new InMemoryConfigChangeStore());
  // AI-710: the dashboard's stored days, stage moves and deploy records count too.
  const dashStores = [
    countReads(new InMemoryDashboardDayStore()),
    countReads(new InMemoryStageMoveStore()),
    countReads(new InMemoryDeploymentStore()),
  ] as const;
  const grants = new InMemoryOAuthGrantStore();
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker: tracker.store,
    runs: runs.store,
    projectVersions: versions.store,
    milestones: milestones.store,
    configChanges: configChanges.store,
    dashboardDays: dashStores[0].store,
    stageMoves: dashStores[1].store,
    deployments: dashStores[2].store,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
  });
  const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
  const reads = () =>
    tracker.reads() +
    runs.reads() +
    versions.reads() +
    milestones.reads() +
    configChanges.reads() +
    dashStores.reduce((n, o) => n + o.reads(), 0);
  const reset = () => {
    dashStores.forEach((o) => o.reset());
    tracker.reset();
    runs.reset();
    versions.reset();
    milestones.reset();
    configChanges.reset();
  };
  const get = (path: string) =>
    Promise.resolve(app.request(path, { headers: { authorization: "Bearer andy" } })).then(
      async (r) => {
        expect(r.status).toBe(200);
        return r.json() as Promise<unknown[]>;
      },
    );
  return { app, call, reads, reset, get, story, tracker, versions: versions.store };
}

/** Documents read by `act` in a fresh project of each size. */
async function readsAt(act: (s: Awaited<ReturnType<typeof setup>>) => Promise<unknown>) {
  const counts: number[] = [];
  for (const others of [10, 200]) {
    const s = await setup(others);
    s.reset();
    await act(s);
    counts.push(s.reads());
  }
  return counts;
}

describe("reads per call (AI-222)", () => {
  it("GivenAStoryWithOneBlocker_WhenStatusIsCalled_ThenReadsStayFlatAsTheProjectGrows", async () => {
    const [small, large] = await readsAt(async (s) => {
      const result = await s.call("status", { ticket: s.story.key });
      expect(result.isError).toBe(false);
      expect(result.data.statusLine.text).toContain("AI-");
    });
    expect(large).toBe(small);
    // The ticket, questions, history, project, runs, in-flight runs and the one blocker.
    expect(large).toBeLessThanOrEqual(10 + 1);
  });

  it("GivenNoChange_WhenMcpDashboardIsCalledTwice_ThenTheSecondCallReadsAtMostTenDocuments", async () => {
    // AI-710: MCP dashboard read 500 to 2,100 documents a call in production.
    for (const args of [{ project: "AI" }, {}]) {
      const [small, large] = await readsAt(async (s) => {
        expect((await s.call("dashboard", args)).isError).toBe(false);
        s.reset();
        expect((await s.call("dashboard", args)).isError).toBe(false);
      });
      expect(large, JSON.stringify(args)).toBe(small);
      expect(large, JSON.stringify(args)).toBeLessThanOrEqual(10);
    }
  });

  it("GivenACachedDashboard_WhenATicketChanges_ThenTheNextCallShowsIt", async () => {
    const s = await setup(5);
    const created = async () => {
      const r = await s.call("dashboard", { project: "AI" });
      return JSON.stringify(r.data);
    };
    const before = await created();
    await s.call("create_ticket", { project: "AI", title: "New one", type: "chore" });
    expect(await created()).not.toBe(before);
  });

  it("GivenNoChange_WhenNextActionsIsReadAgain_ThenItReadsOneCounterAtAnySize", async () => {
    // AI-815: a first read was up to 2,800 documents in production.
    const [small, large] = await readsAt(async (s) => {
      await s.get("/api/projects/ai/next-actions");
      s.reset();
      await s.get("/api/projects/ai/next-actions");
    });
    expect(large).toBe(small);
    expect(large).toBe(1);
  });

  it("GivenCachedNextActions_WhenATicketIsCreated_ThenTheNextReadShowsIt", async () => {
    const s = await setup(5);
    const first = JSON.stringify(await s.get("/api/projects/ai/next-actions"));
    await s.call("ask_question", { ticket: s.story.key, text: "Which way?" });
    expect(JSON.stringify(await s.get("/api/projects/ai/next-actions"))).not.toBe(first);
  });

  it("GivenAnUnchangedBoard_WhenPolledAgain_ThenAtMostFiveReadsAtAnySize", async () => {
    const [small, large] = await readsAt(async (s) => {
      await s.get("/api/projects/ai/board");
      s.reset();
      await s.get("/api/projects/ai/board");
    });
    expect(large).toBe(small);
    expect(large).toBe(1);
  });

  it("GivenAnUnchangedBoard_WhenMcpBoardIsCalled_ThenItSharesTheRoutesReadAndReadsOneCounter", async () => {
    const [small, large] = await readsAt(async (s) => {
      await s.get("/api/projects/ai/board");
      s.reset();
      const result = await s.call("board", { project: "AI" });
      expect(result.isError).toBe(false);
    });
    expect(large).toBe(small);
    // AI-296: the same reader and read cache as the route (ADR-0126): the version counter, and
    // the project (AI-181: whether it deploys, for the Verifying lane), and the project list
    // (AI-457: no size has 3 finished tickets, so estimates look at the other projects' boards).
    expect(large).toBe(3);
  });

  it("GivenAnUnchangedBoard_WhenTheRoadmapIsRead_ThenItReadsTheProjectOneCounterAndOneMilestoneList", async () => {
    const [small, large] = await readsAt(async (s) => {
      await s.get("/api/projects/ai/board");
      s.reset();
      await s.app.request("/api/projects/ai/roadmap", {
        headers: { authorization: "Bearer andy" },
      });
    });
    expect(large).toBe(small);
    // AI-305: the project, its version counter (ADR-0126) and its milestone list; AI-457: the
    // project list, as no size has 3 finished tickets for an estimate.
    expect(large).toBe(4);
  });

  it("GivenAnUnchangedProject_WhenWorkIsPolledAgain_ThenItReadsTheProjectsAndOneCounterEach", async () => {
    const [small, large] = await readsAt(async (s) => {
      await s.get("/api/work?view=needs-me");
      s.reset();
      await s.get("/api/work?view=blocked");
    });
    expect(large).toBe(small);
    // AI-198: the project list (one project here) and its version counter (ADR-0126).
    expect(large).toBe(2);
  });

  it("GivenAnUnchangedTicketList_WhenPolledAgain_ThenAtMostFiveReadsAtAnySize", async () => {
    const [small, large] = await readsAt(async (s) => {
      await s.get("/api/projects/ai/tickets");
      s.reset();
      await s.get("/api/projects/ai/tickets");
    });
    expect(large).toBe(small);
    expect(large).toBeLessThanOrEqual(5);
  });

  it("GivenAnUnchangedInbox_WhenNeedsYouIsPolledAgain_ThenItReadsOneCounterAtAnySize", async () => {
    // AI-707: the inbox polls every 5 s; at 19 to 40 reads a poll it was 38% of all reads.
    const [small, large] = await readsAt(async (s) => {
      await s.get("/api/needs-you");
      s.reset();
      await s.get("/api/needs-you");
    });
    expect(large).toBe(small);
    expect(large).toBe(1);
  });

  it("GivenACachedInbox_WhenAQuestionIsAsked_ThenTheNextPollShowsIt", async () => {
    const s = await setup(3);
    await s.get("/api/needs-you");
    const asked = await s.call("ask_question", { ticket: s.story.key, text: "Which one?" });
    expect(asked.isError).toBe(false);
    const inbox = (await s.get("/api/needs-you")) as unknown as { questions: { text: string }[] };
    expect(inbox.questions.map((q) => q.text)).toEqual(["Which one?"]);
  });

  it("GivenACachedInbox_WhenAWebWriteSucceeds_ThenTheNextPollReadsFresh", async () => {
    // A write no ticket store sees (here a setting) still moves the all-projects counter.
    const s = await setup(3);
    await s.get("/api/needs-you");
    const before = await s.versions.get(ALL_PROJECTS);
    const send = (method: string, path: string, body?: unknown) =>
      Promise.resolve(
        s.app.request(path, {
          method,
          headers: { authorization: "Bearer andy", "content-type": "application/json" },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    expect((await send("POST", "/api/projects/nope/tickets", { title: "x" })).status).toBe(404);
    // Past the access check and refused by the route itself: a failed write moves nothing.
    expect((await send("POST", "/api/projects/ai/tickets", { title: "" })).status).toBe(400);
    expect(await s.versions.get(ALL_PROJECTS)).toBe(before);
    expect((await send("PATCH", "/api/projects/ai", { autoRefine: true })).status).toBe(200);
    expect(await s.versions.get(ALL_PROJECTS)).toBeGreaterThan(before);
    s.reset();
    await s.get("/api/needs-you");
    expect(s.reads()).toBeGreaterThan(1);
  });

  it.each(["/api/roadmap", "/api/config-changes"])(
    "GivenNothingChanged_When%sIsPolledAgain_ThenItReadsOneCounterAtAnySize",
    async (path) => {
      // AI-708: the roadmap poll was 14% of all reads (median 38 a call, up to 874).
      const [small, large] = await readsAt(async (s) => {
        await s.get(path);
        s.reset();
        await s.get(path);
      });
      expect(large).toBe(small);
      expect(large).toBe(1);
    },
  );

  it("GivenACachedRoadmap_WhenAMilestoneIsCreatedOverMcp_ThenTheNextPollShowsIt", async () => {
    const s = await setup(3);
    type All = { projects: { milestones: { name: string }[] }[] };
    const titles = async () =>
      ((await s.get("/api/roadmap")) as unknown as All).projects.flatMap((p) =>
        p.milestones.map((m) => m.name),
      );
    expect(await titles()).toEqual([]);
    const made = await s.call("create_milestone", {
      project: "AI",
      name: "First release",
      outcome: "People can use it.",
      reason: "Testing the cached roadmap.",
    });
    expect(made.isError).toBe(false);
    expect(await titles()).toEqual(["First release"]);
  });

  it("GivenACachedBoard_WhenATicketChanges_ThenTheNextPollShowsIt", async () => {
    const s = await setup(3);
    await s.get("/api/projects/ai/board");
    await s.call("edit_ticket", { ticket: s.story.key, title: "Story, renamed" });
    const board = (await s.get("/api/projects/ai/board")) as { key: string; title: string }[];
    expect(board.find((t) => t.key === s.story.key)?.title).toBe("Story, renamed");
  });

  it("GivenAProjectWithArchivedTickets_WhenATicketIsCreatedAndMoved_ThenNoArchivedTicketIsRead", async () => {
    const s = await setup(20);
    s.reset();
    const created = await s.call("create_ticket", {
      project: "ai",
      title: "New chore",
      type: "chore",
      parent: undefined,
    });
    expect(created.isError).toBe(false);
    await s.call("move_ticket", { ticket: s.story.key, to: "ready" });
    const archived = s.tracker
      .returned()
      .filter(
        (d): d is { archived: boolean } => typeof d === "object" && d !== null && "archived" in d,
      )
      .filter((t) => t.archived);
    expect(archived).toEqual([]);
  });

  it("GivenSparseProjects_WhenEveryProjectsRoadmapIsRead_ThenReadsGrowWithProjectsNotTheirSquare", async () => {
    // AI-457: no project has 3 finished tickets of a size, so each one's estimates look at the
    // others' boards; one pool per call reads each of them once, not once per project.
    const at = async (projects: number) => {
      const s = await setup(0);
      for (let i = 1; i < projects; i++)
        await s.tracker.store.createProject({ name: `P${i}`, key: `P${i}` });
      await s.get("/api/roadmap");
      s.reset();
      await s.get("/api/roadmap");
      return s.reads();
    };
    const [three, six, twelve] = [await at(3), await at(6), await at(12)];

    expect(twelve - six).toBe(2 * (six - three));
  });
});
