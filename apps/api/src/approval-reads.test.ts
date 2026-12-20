import {
  InMemoryEpicBreakdownStore,
  InMemoryMilestoneStore,
  InMemoryOAuthGrantStore,
  InMemoryProjectVersions,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type DraftedTicket,
} from "@andy/contracts";
import { countReads } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { parseAllowList, type TokenVerifier } from "./auth";
import { ClientMetadataResolver } from "./mcp/client-metadata";
import { mcpCaller } from "./mcp/test-client";
import { ownerOnlyAccess } from "./project-access";

/**
 * AI-895: approving a plan change and an epic breakdown read 4.5k and 3.9k documents in
 * production (Dec 13): each created ticket re-read the project's tickets, events and milestones.
 * These count the documents one approval reads, in a project with 200 other tickets.
 */

const PUBLIC_URL = "https://control-plane.example.run.app";
const verifier: TokenVerifier = {
  async verify(token) {
    if (token !== "andy") throw new Error("bad token");
    return { uid: "andy", email: "andy@example.com", emailVerified: true };
  },
};

const drafted = (i: number): DraftedTicket => ({
  title: `Ticket ${i}`,
  type: "feature",
  size: "S",
  sizeReason: "One route.",
  body: `Why and what for ticket ${i}.`,
  // Odd ones miss the Ready checklist (no EARS criterion), so they go to Up next instead.
  acceptanceCriteria: [
    i % 2 === 0 ? `When Andy opens page ${i}, the system shall show it.` : `Page ${i} shows.`,
  ],
  touches: [],
  blockedBy: i > 0 ? [i - 1] : [],
});

/**
 * A project with `others` filler tickets (half of them archived Done, half in Ideas), auto-build
 * and auto-refine on, among 10 projects: each wake of the build queue reads every project.
 */
async function setup(others: number) {
  const raw = new InMemoryWorkTracker();
  const project = await raw.createProject({ name: "Andy Intelligence", key: "AI" });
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
  await raw.updateProject(project.id, { autoBuild: true, buildEnabled: true, autoRefine: true });
  for (let p = 1; p < 10; p++) await raw.createProject({ name: `Other ${p}`, key: `O${p}` });
  const rawMilestones = new InMemoryMilestoneStore();
  const rawBreakdowns = new InMemoryEpicBreakdownStore();
  const counted = [
    countReads(raw),
    countReads(new InMemoryRunStore()),
    countReads(new InMemoryProjectVersions()),
    countReads(rawMilestones),
    countReads(rawBreakdowns),
  ] as const;
  const [tracker, runs, versions, milestones, breakdowns] = counted;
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
    epicBreakdowns: breakdowns.store,
    mcp: { publicUrl: PUBLIC_URL, grants, clients: new ClientMetadataResolver() },
  });
  const call = await mcpCaller(app, grants, `${PUBLIC_URL}/mcp`);
  const reads = () => counted.reduce((n, c) => n + c.reads(), 0);
  const reset = () => counted.forEach((c) => c.reset());
  return { raw, project, rawMilestones, rawBreakdowns, call, reads, reset };
}

describe("reads per approval (AI-895)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAPlanChangeOfThreeEpicsAndFifteenTickets_WhenApproved_ThenItReadsUnder300Documents", async () => {
    const s = await setup(200);
    const at = new Date().toISOString();
    await s.raw.updateProject(s.project.id, {
      planChange: {
        status: "proposed",
        sections: [],
        proposal: {
          overview: { what: "Runs by week.", why: "Andy plans weekly.", how: "Chart first." },
          summary: "Adds a milestone for weekly runs.",
          milestones: [
            {
              action: "add",
              milestoneId: null,
              name: "M2: Weekly runs",
              outcome: "Andy sees runs by week.",
              epics: [0, 1, 2].map((e) => ({ title: `Epic ${e}`, outcome: `Outcome ${e}.` })),
            },
          ],
          ticketsFor: { kind: "new" },
          tickets: Array.from({ length: 15 }, (_, i) => drafted(i)),
          questions: [],
        },
        answers: {},
        reason: null,
        note: null,
        created: null,
        decidedBy: null,
        decidedAt: null,
        approvalLeaseUntil: null,
        proposedBy: "user:andy",
        proposedAt: at,
        updatedAt: at,
      },
    });
    s.reset();

    const approved = await s.call("approve_plan_change", { project: "AI" });

    expect(approved.isError, JSON.stringify(approved.data)).toBe(false);
    const made = (await s.raw.listTickets(s.project.id)).filter((t) => !t.title.startsWith("Fil"));
    expect(made.filter((t) => t.type === "epic")).toHaveLength(3);
    const stories = made.filter((t) => t.type !== "epic");
    expect(stories).toHaveLength(15);
    // Sent on in one batch: Ready when the checklist is met, else Up next in draft order.
    expect(stories.filter((t) => t.stage === "ready")).toHaveLength(8);
    const upNext = stories.filter((t) => t.upNextRank !== null);
    expect(upNext.map((t) => t.title)).toEqual([1, 3, 5, 7, 9, 11, 13].map((i) => `Ticket ${i}`));
    expect(upNext.map((t) => t.upNextRank).sort()).toEqual(upNext.map((t) => t.upNextRank));
    expect(s.reads()).toBeLessThan(300);
  });

  it("GivenAnEpicBreakdownOfEightTickets_WhenApproved_ThenItReadsUnder300Documents", async () => {
    const s = await setup(200);
    const epic = await s.raw.createTicket(
      s.project.id,
      { type: "epic", title: "M1: Log runs", outcome: "Andy logs a run." },
      "andy",
    );
    const at = new Date().toISOString();
    await s.rawMilestones.create({
      id: "m1",
      projectId: s.project.id,
      name: "M1: Log runs",
      outcome: "Andy logs a run.",
      order: 0,
      status: "approved",
      createdAt: at,
      updatedAt: at,
    });
    await s.raw.updateTicket(s.project.id, epic.id, { fields: { milestoneId: "m1" } }, "andy");
    await s.rawBreakdowns.put(
      {
        projectId: s.project.id,
        epicId: epic.id,
        status: "proposed",
        proposal: {
          summary: "Form first, then the list.",
          tickets: Array.from({ length: 8 }, (_, i) => drafted(i)),
          questions: [],
        },
        proposedBy: "system",
        proposedAt: at,
        decidedBy: null,
        decidedAt: null,
        reason: null,
        ticketIds: [],
        questionIds: [],
        approvalLeaseUntil: null,
        approvalQueuedAt: null,
        toUpNext: true,
        splitKept: null,
        splitEpicIds: [],
        updatedAt: at,
      },
      null,
    );
    s.reset();

    const approved = await s.call("approve_epic_breakdown", { ticket: epic.key });

    expect(approved.isError, JSON.stringify(approved.data)).toBe(false);
    const children = (await s.raw.listTickets(s.project.id)).filter((t) => t.parentId === epic.id);
    expect(children).toHaveLength(8);
    expect(s.reads()).toBeLessThan(300);
  });
});
