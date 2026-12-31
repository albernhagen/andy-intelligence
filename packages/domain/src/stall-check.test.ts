import {
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryStallStore,
  InMemoryWorkTracker,
  type QueuedCheck,
  type RunPatch,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { DEFAULT_ROUTING } from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STALL_CHECK_BUDGET_MS,
  STALL_CHECK_MAX_TICKETS,
  StallCheck,
  nextStallCheckAt,
} from "./stall-check";
import { quotaHeldUntil } from "./route-fallback";
import { effectiveRouting } from "./route-resolver";

/** AI-987: the hourly stall check records open work nothing moves. */

const HOUR = 3_600_000;
const PR_URL = "https://github.com/albernhagen/medi/pull";

describe("stall check", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let stalls: InMemoryStallStore;
  let resumesAt: string | null;
  let queued: QueuedCheck[];
  let check: StallCheck;

  beforeEach(async () => {
    clock = Date.parse("2026-12-22T08:00:00.000Z");
    const now = () => new Date(clock);
    tracker = new InMemoryWorkTracker(now);
    runs = new InMemoryRunStore(now);
    stalls = new InMemoryStallStore();
    resumesAt = null;
    queued = [];
    check = new StallCheck({
      tracker,
      runs,
      stalls,
      resumesAt: async () => resumesAt,
      queue: {
        scheduleCheck: async (c) => {
          queued.push(c);
          return "scheduled";
        },
      },
      now,
    });
    await tracker.createProject({ name: "Medi", key: "MEDI", repos: [] });
    await tracker.updateProject("medi", { buildEnabled: true });
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  async function ticket(stage: Stage, blockedBy: string[] = []): Promise<Ticket> {
    const t = await tracker.createTicket("medi", { title: "Work", type: "chore" }, "andy");
    return tracker.updateTicket(
      "medi",
      t.id,
      { stage: { to: stage, forced: true, reason: null }, fields: { blockedBy } },
      "andy",
    );
  }

  async function run(t: Ticket, patch: RunPatch, from: "queued" | null = "queued") {
    const r = await runs.create({
      projectId: "medi",
      ticketId: t.id,
      step: "build",
      route: { harness: "claude-code", provider: "claude-sub", model: "opus" },
      tier: null,
      deadline: null,
      prompt: null,
      maxTurns: null,
    });
    return from ? runs.update(r.id, patch, [from]) : r;
  }

  const open = async () => (await stalls.listOpen("medi")).map((s) => s.ticketKey);

  it("GivenOpenWorkIdlePastTwoHoursWithNothingMovingIt_WhenChecked_ThenItIsRecordedAsAStall", async () => {
    const t = await ticket("ready_for_review");
    await run(t, { status: "failed", links: { pullRequest: `${PR_URL}/7` } });
    clock += 2 * HOUR + 60_000;

    const [result] = await check.pass();

    expect(result).toEqual({ projectId: "medi", stalls: 1, capped: false });
    const [stall] = await stalls.listOpen("medi");
    expect(stall).toMatchObject({ ticketKey: t.key, prNumber: 7, stage: "ready_for_review" });
  });

  it("GivenWorkIdleUnderTwoHours_WhenChecked_ThenNoStall", async () => {
    await ticket("in_progress");
    clock += 2 * HOUR - 60_000;
    await check.pass();
    expect(await open()).toEqual([]);
  });

  it("GivenARunningOrQueuedTask_WhenChecked_ThenNoStall", async () => {
    const running = await ticket("in_progress");
    await run(running, { status: "running" });
    const queuedStart = await ticket("in_progress");
    await tracker.updateTicket(
      "medi",
      queuedStart.id,
      { fields: { queuedStep: "build", queuedAt: new Date(clock).toISOString() } },
      "system",
    );
    clock += 3 * HOUR;
    await check.pass();
    expect(await open()).toEqual([]);
  });

  it("GivenADatedWaitThatResumesOnItsOwn_WhenChecked_ThenNoStall", async () => {
    await ticket("in_progress");
    clock += 3 * HOUR;
    resumesAt = new Date(clock + HOUR).toISOString();
    await check.pass();
    expect(await open()).toEqual([]);
  });

  // AI-1497: one project's low pause level must not read as a quota wait for every project.
  it("GivenTwoProjectsAtDifferentPauseLevels_WhenChecked_ThenOnlyTheHeldOneWaits", async () => {
    await tracker.createProject({ name: "Low", key: "LOW", repos: [] });
    await tracker.updateProject("low", { buildEnabled: true });
    await ticket("in_progress");
    const low = await tracker.createTicket("low", { title: "Work", type: "chore" }, "andy");
    await tracker.updateTicket(
      "low",
      low.id,
      { stage: { to: "in_progress", forced: true, reason: null } },
      "andy",
    );
    clock += 3 * HOUR;
    const quota = new InMemoryQuotaStore();
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 65,
        resetsAt: new Date(clock + HOUR).toISOString(),
        source: "test",
        takenAt: new Date(clock).toISOString(),
        confidence: "high",
      },
    ]);
    const perProject = new StallCheck({
      tracker,
      runs,
      stalls,
      resumesAt: async (projectId) => {
        const routing = effectiveRouting(DEFAULT_ROUTING, null, projectId);
        const claude = routing.providers["claude-sub"];
        const pausePct = projectId === "low" ? 60 : 95;
        routing.providers = {
          ...routing.providers,
          "claude-sub": { ...claude, warnPct: pausePct - 10, pausePct },
        };
        const until = await quotaHeldUntil(quota, routing, new Date(clock));
        return until?.toISOString() ?? null;
      },
      queue: null,
      now: () => new Date(clock),
    });

    await perProject.pass();

    expect(await open()).toEqual(["MEDI-1"]);
    expect(await stalls.listOpen("low")).toEqual([]);
  });

  it("GivenAFailedDatedWaitRead_WhenChecked_ThenStallsAreStillRecorded", async () => {
    const t = await ticket("in_progress");
    clock += 3 * HOUR;
    const failing = new StallCheck({
      tracker,
      runs,
      stalls,
      resumesAt: async () => {
        throw new Error("quota down");
      },
      queue: null,
      now: () => new Date(clock),
    });
    await failing.pass();
    expect(await open()).toEqual([t.key]);
  });

  it("GivenAPrWaitingOnlyForAndysMerge_WhenChecked_ThenNoStall", async () => {
    const t = await ticket("ready_for_review");
    await run(t, {
      status: "succeeded",
      links: { pullRequest: `${PR_URL}/8` },
      mergeVerdict: "wait",
      verdictReasons: ["kept_path"],
    });
    clock += 3 * HOUR;
    await check.pass();
    expect(await open()).toEqual([]);
  });

  it("GivenAHaltingBlocker_WhenChecked_ThenTheTicketIsNotRecorded", async () => {
    const t = await ticket("in_progress");
    await tracker.updateTicket(
      "medi",
      t.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: {
            kind: "system",
            cause: "main_red_fix",
            note: "The fix couldn't start.",
            at: new Date(clock).toISOString(),
          },
        },
      },
      "system",
    );
    clock += 3 * HOUR;
    await check.pass();
    expect(await open()).toEqual([]);
  });

  it("GivenReadyTicketsBlockedByAStalledTicket_WhenChecked_ThenTheyAreListedUnderIt", async () => {
    const stalled = await ticket("in_progress");
    const r1 = await ticket("ready", [stalled.id]);
    // A blocker named by key, as some tickets store it, chains the same way.
    const r2 = await ticket("ready", [r1.key]);
    await ticket("ready");
    clock += 3 * HOUR;

    const [result] = await check.pass();

    expect(result?.stalls).toBe(1);
    const [stall] = await stalls.listOpen("medi");
    expect(stall).toMatchObject({ ticketKey: stalled.key, blocked: [r1.key, r2.key] });
  });

  it("GivenARecordedStall_WhenItMovesAgainOrCloses_ThenTheNextCheckStopsCountingIt", async () => {
    const moving = await ticket("in_progress");
    const closing = await ticket("ready_for_review");
    clock += 3 * HOUR;
    await check.pass();
    expect(await open()).toHaveLength(2);

    await run(moving, { status: "running" });
    await tracker.updateTicket(
      "medi",
      closing.id,
      { stage: { to: "done", forced: true, reason: null } },
      "andy",
    );
    clock += HOUR;
    await check.pass();

    expect(await open()).toEqual([]);
  });

  it("GivenMoreIdleTicketsThanTheCap_WhenChecked_ThenItStopsLogsAndKeepsWhatItFound", async () => {
    const tickets: Ticket[] = [];
    for (let i = 0; i < STALL_CHECK_MAX_TICKETS + 2; i++) {
      tickets.push(await ticket("in_progress"));
      clock += 1000;
    }
    clock += 3 * HOUR;
    const reads = vi.spyOn(runs, "listForTicket");

    const [result] = await check.pass();

    expect(reads).toHaveBeenCalledTimes(STALL_CHECK_MAX_TICKETS);
    expect(result).toMatchObject({ stalls: STALL_CHECK_MAX_TICKETS, capped: true });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("stall check capped"));
  });

  it("GivenMoreIdlePrsWaitingForMergeThanTheCapOlderThanAStall_WhenCheckedTwoHours_ThenTheStallIsRecorded", async () => {
    for (let i = 0; i < STALL_CHECK_MAX_TICKETS + 1; i++) {
      const waiting = await ticket("ready_for_review");
      await run(waiting, {
        status: "succeeded",
        links: { pullRequest: `${PR_URL}/${i + 100}` },
        mergeVerdict: "wait",
        verdictReasons: ["kept_path"],
      });
      clock += 1000;
    }
    // The newest idle ticket, behind every waiting PR when ordered least recently changed first.
    const stalled = await ticket("in_progress");
    clock += 3 * HOUR;

    await check.pass();
    clock += HOUR;
    await check.pass();

    expect(await open()).toEqual([stalled.key]);
  });

  it("GivenACheckOutOfTime_WhenChecked_ThenItStopsStartingProjectsAndTheNextHourStartsElsewhere", async () => {
    await tracker.createProject({ name: "Pharm", key: "PHARM", repos: [] });
    await tracker.updateProject("pharm", { buildEnabled: true });
    const list = tracker.listTickets.bind(tracker);
    vi.spyOn(tracker, "listTickets").mockImplementation(async (projectId) => {
      clock += STALL_CHECK_BUDGET_MS;
      return list(projectId);
    });

    const first = await check.pass();
    clock += HOUR;
    const second = await check.pass();

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0]?.projectId).not.toBe(first[0]?.projectId);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("stall check out of time"));
  });

  it("GivenAFailedRead_WhenChecked_ThenItLogsAndLeavesRecordedStallsUnchanged", async () => {
    await ticket("in_progress");
    clock += 3 * HOUR;
    await check.pass();
    const before = await stalls.listOpen("medi");
    await ticket("in_progress");
    clock += 3 * HOUR;
    vi.spyOn(runs, "listForTicket").mockRejectedValueOnce(new Error("store down"));

    const [result] = await check.pass();

    expect(result?.stalls).toBeNull();
    expect(await stalls.listOpen("medi")).toEqual(before);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining("stall check read failed"));
  });

  it("GivenAPausedProject_WhenChecked_ThenItsStallsClose", async () => {
    await ticket("in_progress");
    clock += 3 * HOUR;
    await check.pass();
    await tracker.updateProject("medi", { paused: true });
    await check.pass();
    expect(await open()).toEqual([]);
  });

  it("GivenAnyTime_WhenTheNextCheckIsQueued_ThenItIsHalfPastTheNextHour", async () => {
    expect(nextStallCheckAt(new Date("2026-12-22T08:10:00.000Z"))).toBe("2026-12-22T08:30:00.000Z");
    expect(nextStallCheckAt(new Date("2026-12-22T08:30:00.000Z"))).toBe("2026-12-22T09:30:00.000Z");
    await check.scheduleNext();
    expect(queued).toEqual([{ kind: "stall_check", at: "2026-12-22T08:30:00.000Z" }]);
  });
});
