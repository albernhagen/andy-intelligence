import { describe, expect, it, vi } from "vitest";
import type { Question, Ticket } from "@andy/contracts";
import { NO_DEPENDENCY_ALERTS } from "@andy/domain";
import { readWaiting, type WaitingSources } from "./waiting-counts";

const ticket = { id: "t1", projectId: "ai", stage: "backlog", archived: false } as Ticket;
const question = { id: "q1", ticketId: "t1", projectId: "ai" } as Question;
const epic = (key: string) => ({ key, title: key, stage: "backlog", progress: { total: 0 } });
const fresh = {
  projectId: "medi",
  milestones: [
    { id: "m1", name: "M1", status: "approved", done: false, epicKeys: ["MEDI-1", "MEDI-2"] },
  ],
  epics: [epic("MEDI-1"), epic("MEDI-2")],
};

const sources = (): WaitingSources =>
  ({
    service: { needsYou: () => Promise.resolve({ questions: [question], tickets: [ticket] }) },
    plans: { waiting: () => Promise.resolve([{ projectId: "ops" }]) },
    breakdowns: { waiting: () => Promise.resolve([{ projectId: "medi", epicKey: "MEDI-2" }]) },
    milestoneInterview: { waiting: () => Promise.resolve([]) },
    alertCounts: {
      read: () =>
        Promise.resolve({
          ...NO_DEPENDENCY_ALERTS,
          groups: [{ projectId: "ai" }],
          problems: [{ projectId: "ops" }],
        }),
    },
    waitingMerges: {
      read: () => Promise.resolve({ merges: [{ projectId: "ai" }], truncated: false }),
    },
    configProposals: {
      listPending: () =>
        Promise.resolve([
          ...Array.from({ length: 5 }, () => ({ projectId: "ai" })),
          { projectId: "secret" },
          { projectId: null },
        ]),
    },
    roadmap: { all: () => Promise.resolve({ projects: [fresh], truncated: false }) },
  }) as unknown as WaitingSources;

describe("readWaiting (AI-539)", () => {
  it("GivenEveryKindOfInboxRow_WhenRead_ThenTheTotalCountsEachOnceAndUnreadableOnesAreLeftOut", async () => {
    const canRead = (id: string) => Promise.resolve(id !== "secret");
    const { counts, epicsToBreakDown } = await readWaiting(sources(), "user:u", canRead);
    // MEDI-2 has a drafted breakdown waiting: counted under decisions, not to break down.
    expect(epicsToBreakDown.map((e) => e.key)).toEqual(["MEDI-1"]);
    expect(counts).toMatchObject({
      tickets: 1,
      decisions: 2,
      alerts: 2,
      merges: 1,
      configProposals: 6,
      epicsToBreakDown: 1,
      total: 13,
    });
    expect(Object.fromEntries(counts.byProject)).toEqual({ ai: 8, ops: 2, medi: 2 });
  });

  it("GivenAPlanChangeWaiting_WhenReadByTheOwner_ThenItIsListedAndCountedUnderDecisions", async () => {
    const planChanges = {
      waiting: () => Promise.resolve([{ projectId: "ops", status: "proposed" }]),
    } as unknown as WaitingSources["planChanges"];
    const src = { ...sources(), planChanges };
    const all = () => Promise.resolve(true);
    const owner = await readWaiting(src, "user:u", all);
    expect(owner.planChanges).toHaveLength(1);
    expect(owner.counts.decisions).toBe(3);
    // Owner-only, as on the web: an agent reading the inbox sees none.
    const agent = await readWaiting(src, "agent:run-1", all);
    expect(agent.planChanges).toEqual([]);
    expect(agent.counts.decisions).toBe(2);
  });

  it("GivenRoadmapsPassedIn_WhenRead_ThenTheyReplaceTheEveryProjectRead", async () => {
    const { counts } = await readWaiting(sources(), "user:u", () => Promise.resolve(true), {
      roadmaps: [],
    });
    expect(counts.epicsToBreakDown).toBe(0);
  });

  it("GivenAutoPlanOnAndNotHeld_WhenRead_ThenItsEpicsToBreakDownAreNotCounted", async () => {
    const tracker = {
      listProjects: () =>
        Promise.resolve([{ id: "medi", autoPlan: true, pendingSectionChanges: [] }]),
    } as unknown as WaitingSources["tracker"];
    const { counts } = await readWaiting({ ...sources(), tracker }, "user:u", () =>
      Promise.resolve(true),
    );
    expect(counts.epicsToBreakDown).toBe(0);
  });

  // A count is read-only (MCP `status`, What's next): only `list_needs_me` reads through the
  // bumps, which may start bump tickets.
  it("GivenTheBumpsReader_WhenCountedWithoutStartBumps_ThenOnlyThePlainReaderIsRead", async () => {
    const bumps = vi.fn(() => Promise.resolve(NO_DEPENDENCY_ALERTS));
    const src = { ...sources(), dependencyAlerts: { read: bumps } } as WaitingSources;
    const allowed = () => Promise.resolve(true);
    expect((await readWaiting(src, "user:u", allowed)).counts.alerts).toBe(2);
    expect(bumps).not.toHaveBeenCalled();
    expect((await readWaiting(src, "user:u", allowed, { startBumps: true })).counts.alerts).toBe(0);
    expect(bumps).toHaveBeenCalledOnce();
  });

  it("GivenAProject_WhenCounted_ThenItsHostReadsAreScopedToIt", async () => {
    const merges = vi.fn(() => Promise.resolve({ merges: [], truncated: false }));
    const alerts = vi.fn(() => Promise.resolve(NO_DEPENDENCY_ALERTS));
    const proposals = vi.fn(() => Promise.resolve([]));
    const src = {
      ...sources(),
      waitingMerges: { read: merges },
      alertCounts: { read: alerts },
      configProposals: { listPending: proposals },
    } as unknown as WaitingSources;
    await readWaiting(src, "user:u", () => Promise.resolve(true), { projectId: "ai" });
    expect(merges).toHaveBeenCalledWith("ai");
    expect(alerts).toHaveBeenCalledWith("ai");
    expect(proposals).toHaveBeenCalledWith("ai");
  });

  // AI-778: one row per readable project; a scoped count keeps only its own project.
  it("GivenReviewProposalsInTwoProjects_WhenRead_ThenUnreadableAndOutOfScopeOnesAreLeftOut", async () => {
    const project = (id: string) => ({
      id,
      key: id.toUpperCase(),
      name: id,
      pendingSectionChanges: [{ sectionId: "product.users", source: "review" }],
    });
    const tracker = {
      listProjects: () => Promise.resolve([project("ai"), project("secret"), project("ops")]),
    } as unknown as WaitingSources["tracker"];
    const src = { ...sources(), tracker };
    const canRead = (id: string) => Promise.resolve(id !== "secret");
    const all = await readWaiting(src, "user:u", canRead);
    expect(all.sectionProposals.map((r) => r.projectId)).toEqual(["ai", "ops"]);
    expect(all.counts.sectionProposals).toBe(2);
    const scoped = await readWaiting(src, "user:u", canRead, { projectId: "ops" });
    expect(scoped.sectionProposals.map((r) => r.projectId)).toEqual(["ops"]);
    expect(scoped.counts.sectionProposals).toBe(1);
  });

  it("GivenOnlyTheTicketService_WhenRead_ThenOnlyTicketsCount", async () => {
    const { service } = sources();
    const { counts } = await readWaiting({ service }, "user:u", () => Promise.resolve(true));
    expect(counts).toMatchObject({ total: 1, tickets: 1 });
  });
});
