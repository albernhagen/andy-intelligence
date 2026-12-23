import {
  InMemoryAutopilotLog,
  InMemoryWatchdogQueue,
  InMemoryWorkTracker,
  type Run,
  type StartRefusal,
  type Ticket,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT, AUTOPILOT_LIMITS, Autopilot } from "./autopilot";
import {
  AutopilotRoutine,
  ROUTINE_ACTIONS,
  isRoutineKind,
  routineAskedChoice,
  routineChoice,
  routineContext,
  type RoutineContext,
} from "./autopilot-routine";
import { BuildsOff, DomainError } from "./errors";
import { CAUSE_RULES, systemReasonOf } from "./needs-you-reason";
import { READY_REPAIR_PREFIX, isReadyRepair } from "./refine-gate";
import { DISPATCH_FAILED_TEXT, START_RETRY_WAIT_MS } from "./runs";
import { TicketService } from "./tickets";

const FLAGGED_AT = new Date("2026-12-14T10:00:00.000Z");
const NOW = new Date("2026-12-14T12:00:00.000Z");
const OWNER = "user:u1";
const DAY = 24 * 60 * 60_000;
const LIMIT_NOTE = `Build couldn't start: ${DISPATCH_FAILED_TEXT}: API rate limit exceeded for installation ID 1. Start it again from the ticket.`;

function flagged(over: Partial<Ticket> = {}): Ticket {
  return {
    id: "t1",
    key: "AI-1",
    title: "Thing",
    stage: "ready",
    archived: false,
    needsAttention: true,
    needsYouReason: systemReasonOf("start_failed", LIMIT_NOTE, FLAGGED_AT),
    sentBackReason: null,
    upNextRank: null,
    refineAssumptions: [],
    ...over,
  } as Ticket;
}

const notReady = (over: Partial<Ticket> = {}) =>
  flagged({
    stage: "backlog",
    upNextRank: "m",
    needsYouReason: systemReasonOf("not_ready", "Misses size justification.", FLAGGED_AT),
    ...over,
  });

/** A logged repair refine of t1 (AI-1045). */
const repairEntry = () => ({
  id: "a1",
  projectId: "ai",
  kind: "refine_again" as const,
  subject: { type: "ticket" as const, id: "t1", title: "AI-1: Thing" },
  reason: "Refined it again.",
  at: NOW.toISOString(),
  pullRequest: null,
  undoneAt: null,
  undoneBy: null,
});

const ctx: RoutineContext = {
  enabled: true,
  undone: new Set(),
  lastDay: 0,
  retried: new Set(),
  refined: new Set(),
  now: NOW,
};

describe("ROUTINE_ACTIONS", () => {
  it("GivenEachRoutineCause_WhenRead_ThenItNamesAnAutopilotKindTheBatchCanReuse", () => {
    for (const [cause, action] of Object.entries(ROUTINE_ACTIONS)) {
      expect(CAUSE_RULES[cause as keyof typeof ROUTINE_ACTIONS]).toBeDefined();
      expect(isRoutineKind(action.kind)).toBe(true);
    }
    expect(isRoutineKind("restart_task")).toBe(false);
  });
});

describe("routineChoice", () => {
  it("GivenABuildThatCouldntBeDispatchedAnHourAgo_WhenChosen_ThenItRetriesTheBuild", () => {
    expect(routineChoice(flagged(), ctx)).toMatchObject({
      act: true,
      kind: "retry_start",
      step: "build",
    });
  });

  it("GivenARefineThatCouldntBeDispatchedInUpNext_WhenChosen_ThenItRetriesRefine", () => {
    expect(routineChoice(flagged({ stage: "backlog", upNextRank: "m" }), ctx)).toMatchObject({
      act: true,
      kind: "retry_start",
      step: "refine",
    });
  });

  it("GivenTheLimitWindowHasntPassed_WhenChosen_ThenItWaitsForTheReset", () => {
    const soon = new Date(FLAGGED_AT.getTime() + START_RETRY_WAIT_MS - 1);
    expect(routineChoice(flagged(), { ...ctx, now: soon })).toEqual({
      act: false,
      why: "waits_for_reset",
    });
  });

  it("GivenARoutingFailure_WhenChosen_ThenItAsksAndyToFixTheRoute", () => {
    const routing = systemReasonOf(
      "start_failed",
      "Couldn't start a build task: no usable route.",
      FLAGGED_AT,
    );
    expect(routineChoice(flagged({ needsYouReason: routing }), ctx)).toEqual({
      act: false,
      why: "fix_route",
    });
  });

  it("GivenAFlagWrittenWithNoneOfTheFiveRefusals_WhenChosen_ThenItNeverStartsAgain", () => {
    const unknown = {
      ...systemReasonOf("start_failed", "Couldn't start a build task: no repo.", FLAGGED_AT),
      startRecorded: true as const,
    };
    expect(
      routineChoice(flagged({ needsYouReason: unknown }), { ...ctx, cleared: new Set(["t1"]) }),
    ).toEqual({ act: false, why: "no_rule" });
  });

  // AI-868: the stored refusal decides when Autopilot starts it again.
  const refused = (refusedBy: StartRefusal) =>
    flagged({
      needsYouReason: systemReasonOf("start_failed", "Couldn't start.", FLAGGED_AT, undefined, {
        start: { refusedBy, step: "build" },
      }),
    });

  it.each([
    ["routing", "fix_route"],
    ["model_pin", "fix_route"],
    ["builds_off", "builds_off"],
  ] as const)("GivenA%sRefusalNotYetCleared_WhenChosen_ThenItAsks", (refusedBy, why) => {
    expect(routineChoice(refused(refusedBy), ctx)).toEqual({ act: false, why });
    expect(AUTOPILOT_ASK_TEXT[why]).toMatch(/Autopilot starts it once/);
  });

  it.each(["routing", "model_pin", "builds_off"] as const)(
    "GivenA%sRefusalThatCleared_WhenChosen_ThenItStartsAtOnceWithoutTheHourWait",
    (refusedBy) => {
      const justNow = new Date(FLAGGED_AT.getTime() + 1);
      const choice = routineChoice(refused(refusedBy), {
        ...ctx,
        now: justNow,
        cleared: new Set(["t1"]),
      });
      expect(choice).toMatchObject({ act: true, kind: "retry_start", step: "build" });
    },
  );

  it("GivenACapRefusal_WhenChosen_ThenItWaitsAnHourThenStartsAgain", () => {
    const soon = new Date(FLAGGED_AT.getTime() + START_RETRY_WAIT_MS - 1);
    expect(routineChoice(refused("cap"), { ...ctx, now: soon })).toEqual({
      act: false,
      why: "waits_for_cap",
    });
    expect(routineChoice(refused("cap"), ctx)).toMatchObject({
      act: true,
      kind: "retry_start",
      reason: expect.stringContaining("a cap refused it"),
    });
  });

  it("GivenAClearedRefusalAlreadyRetriedToday_WhenChosen_ThenOnceOnly", () => {
    expect(
      routineChoice(refused("routing"), {
        ...ctx,
        cleared: new Set(["t1"]),
        retried: new Set(["t1"]),
      }),
    ).toEqual({ act: false, why: "restarted_once" });
  });

  it("GivenANotReadyUpNextTicket_WhenChosen_ThenItRefinesAgain", () => {
    expect(routineChoice(notReady(), ctx)).toMatchObject({ act: true, kind: "refine_again" });
  });

  it("GivenHeldQuestions_WhenChosen_ThenTheyStayAndys", () => {
    const held = { status: "assumed", demotedBy: "daily", cost: "costly" };
    expect(
      routineChoice(notReady({ refineAssumptions: [held] as Ticket["refineAssumptions"] }), ctx),
    ).toEqual({ act: false, why: "held_questions" });
  });

  it.each([
    ["off", flagged(), { ...ctx, enabled: false }],
    ["undone", flagged(), { ...ctx, undone: new Set(["t1"]) }],
    ["restarted_once", flagged(), { ...ctx, retried: new Set(["t1"]) }],
    ["refined_once", notReady(), { ...ctx, refined: new Set(["t1"]) }],
    ["daily_cap", notReady(), { ...ctx, repairsLastDay: AUTOPILOT_LIMITS.repairsPerDay }],
  ] as const)("GivenAutopilotMustLeaveIt_WhenChosen_ThenItAsksWith%s", (why, ticket, c) => {
    expect(routineChoice(ticket, c)).toEqual({ act: false, why });
    expect(AUTOPILOT_ASK_TEXT[why]).toMatch(/\.$/);
  });

  it("GivenOneRepairRefineSpent_WhenANewNotReadyFlagIsChosen_ThenItIsRefinedOnceMore", () => {
    const earlier = { ...repairEntry(), at: new Date(NOW.getTime() - DAY * 2).toISOString() };
    const c = routineContext({ actions: [earlier] }, NOW);
    expect(routineChoice(notReady(), c)).toMatchObject({ act: true, kind: "refine_again" });
    const spent = routineContext({ actions: [earlier, { ...earlier, id: "a2" }] }, NOW);
    expect(routineChoice(notReady(), spent)).toEqual({ act: false, why: "refined_once" });
  });

  it("GivenEveryRepairSpent_WhenAndyAsksWithDoAll_ThenItIsRefinedAgain", () => {
    const earlier = { ...repairEntry(), at: new Date(NOW.getTime() - DAY * 2).toISOString() };
    const state = { actions: [earlier, { ...earlier, id: "a2" }] };
    expect(routineAskedChoice(notReady(), state, NOW)).toMatchObject({
      act: true,
      kind: "refine_again",
    });
  });

  // AI-1045: repair refines have their own cap, so a used-up shared cap doesn't hold one back.
  it("GivenTheSharedDailyCapUsedUp_WhenANotReadyTicketIsChosen_ThenItIsStillRefined", () => {
    const c = { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay };
    expect(routineChoice(notReady(), c)).toMatchObject({ act: true, kind: "refine_again" });
  });

  it.each([
    ["a not-ready ticket in Ideas", notReady({ upNextRank: null })],
    ["a start failure in progress", flagged({ stage: "in_progress" })],
    ["an unflagged ticket", flagged({ needsAttention: false })],
    ["another cause", flagged({ needsYouReason: systemReasonOf("fix_cap", "x", FLAGGED_AT) })],
    ["a halting fix ticket", flagged({ title: "Fix main: ci is red" })],
  ] as const)("GivenNotARoutineFlag_%s_WhenChosen_ThenNull", (_, ticket) => {
    expect(routineChoice(ticket, ctx)).toBeNull();
  });
});

describe("AutopilotRoutine", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryAutopilotLog;
  let active: Partial<Run>[];
  let runs: {
    start: ReturnType<typeof vi.fn<() => Promise<{ id: string }>>>;
    activeForTicket: ReturnType<typeof vi.fn>;
    cancelForTicket: ReturnType<typeof vi.fn>;
    startCleared: ReturnType<typeof vi.fn<() => Promise<boolean>>>;
  };
  let routine: AutopilotRoutine;
  let queue: InMemoryWatchdogQueue;
  let autopilot: Autopilot;
  let ticket: Ticket;

  const now = () => new Date(clock);
  const current = async () => (await tracker.getTicket("ai", ticket.id))!;

  async function setUp(fields: Partial<Ticket>, stage: "ready" | null): Promise<void> {
    if (stage) {
      await tracker.updateTicket(
        "ai",
        ticket.id,
        { stage: { to: stage, forced: true, reason: null } },
        OWNER,
      );
    }
    await tracker.updateTicket("ai", ticket.id, { fields }, "system");
  }

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = NOW.getTime();
    tracker = new InMemoryWorkTracker(now);
    await tracker.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    ticket = await tracker.createTicket(
      "ai",
      {
        type: "feature",
        title: "Thing",
        body: "Why.",
        acceptanceCriteria: ["It works"],
      },
      OWNER,
    );
    store = new InMemoryAutopilotLog();
    queue = new InMemoryWatchdogQueue();
    active = [];
    runs = {
      start: vi.fn(async () => {
        await tracker.updateTicket(
          "ai",
          ticket.id,
          { fields: { needsAttention: false, needsYouReason: null } },
          "system",
        );
        active = [{ id: "run2" }];
        return { id: "run2" };
      }),
      activeForTicket: vi.fn(async () => active),
      startCleared: vi.fn(async () => false),
      cancelForTicket: vi.fn(async () => {
        active = [];
        return [];
      }),
    };
    const tickets = new TicketService(tracker, null, null, now);
    routine = new AutopilotRoutine(
      tracker,
      store,
      runs as unknown as ConstructorParameters<typeof AutopilotRoutine>[2],
      tickets,
      queue,
      now,
    );
    autopilot = new Autopilot(
      tracker,
      store,
      {
        listPending: async () => [],
        decideMany: async () => ({ changes: [], pullRequest: null, failed: [] }),
      },
      {
        get: async () => null,
        reopen: async () => undefined as never,
        listPending: async () => [],
      },
      null,
      now,
    );
    autopilot.onTicketUndo((p, a, actor) => routine.putBack(p, a, actor));
  });
  afterEach(() => vi.restoreAllMocks());

  describe("a task that couldn't start", () => {
    beforeEach(() =>
      setUp(
        {
          needsAttention: true,
          needsYouReason: systemReasonOf("start_failed", LIMIT_NOTE, FLAGGED_AT),
        },
        "ready",
      ),
    );

    it("GivenTheHourPassed_WhenPassed_ThenItStartsTheBuildOnceLoggedWithTheTask", async () => {
      const [action] = await routine.pass("ai", 5);
      expect(runs.start).toHaveBeenCalledWith("ai", ticket.id, "build");
      expect(action).toMatchObject({ kind: "retry_start", runId: "run2" });
      expect((await autopilot.view("ai")).actions).toHaveLength(1);
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).toHaveBeenCalledTimes(1);
    });

    it("GivenTheStartIsRefused_WhenPassed_ThenTheSlotIsGivenBackAndItStaysFlagged", async () => {
      runs.start.mockRejectedValueOnce(new Error("run cap"));
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect((await autopilot.view("ai")).actions).toEqual([]);
      expect((await current()).needsAttention).toBe(true);
    });

    it("GivenGitHubRefusesTheRetryToo_WhenPassedAgain_ThenTheAttemptCountsAndItIsNotRepeated", async () => {
      runs.start.mockRejectedValue(
        new DomainError("dispatch_failed", "couldn't start the agent task: rate limit"),
      );
      expect(await routine.pass("ai", 5)).toEqual([]);
      clock += 60 * 60_000;
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).toHaveBeenCalledTimes(1);
      const [logged] = (await autopilot.view("ai")).actions;
      expect(logged).toMatchObject({ kind: "retry_start" });
      expect(logged?.reason).toContain("couldn't start again");
      expect((await current()).needsAttention).toBe(true);
      // The flag time moved past the attempt, and a pass is queued for the next day.
      const refusedAt = NOW.getTime();
      expect((await current()).needsYouReason?.at).toBe(new Date(refusedAt + 1).toISOString());
      expect([...queue.queued.values()]).toEqual([
        {
          kind: "autopilot_retry",
          projectId: "ai",
          at: new Date(refusedAt + 1 + DAY + 60_000).toISOString(),
        },
      ]);
      // Not before 24 hours have passed; once more after, as the comment says.
      clock = refusedAt + 23 * 60 * 60_000;
      await routine.pass("ai", 5);
      expect(runs.start).toHaveBeenCalledTimes(1);
      clock = refusedAt + DAY + 60_000;
      await routine.pass("ai", 5);
      expect(runs.start).toHaveBeenCalledTimes(2);
    });

    it("GivenTheFlagChangedDuringARefusedRetry_WhenRefused_ThenItIsLeftAsItIs", async () => {
      runs.start.mockImplementationOnce(async () => {
        await tracker.updateTicket(
          "ai",
          ticket.id,
          { fields: { needsAttention: false, needsYouReason: null } },
          "system",
        );
        throw new DomainError("dispatch_failed", "couldn't start the agent task: rate limit");
      });
      await routine.pass("ai", 5);
      const after = await current();
      expect(after.needsAttention).toBe(false);
      expect(after.needsYouReason).toBeNull();
      expect(queue.queued.size).toBe(0);
    });

    it("GivenAutopilotIsOff_WhenPassed_ThenNothingStarts", async () => {
      await tracker.updateProject("ai", { autopilot: false });
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).not.toHaveBeenCalled();
    });

    it("GivenTheTaskRuns_WhenUndone_ThenItIsCancelledAndTheFlagIsBack", async () => {
      const [action] = await routine.pass("ai", 5);
      await autopilot.undo("ai", action!.id, OWNER);
      expect(runs.cancelForTicket).toHaveBeenCalled();
      const after = await current();
      expect(after.needsAttention).toBe(true);
      expect(after.needsYouReason).toMatchObject({ cause: "start_failed" });
      expect(after.stage).toBe("ready");
    });

    it("GivenTheTaskEnded_WhenUndone_ThenUndoIsRefused", async () => {
      const [action] = await routine.pass("ai", 5);
      active = [];
      await expect(autopilot.undo("ai", action!.id, OWNER)).rejects.toThrow(/already ended/);
      expect((await autopilot.view("ai")).actions[0]?.undoneAt).toBeNull();
    });
  });

  // AI-868: a refusal that waits on Andy's change is started once that change clears it.
  describe("a task a routing or builds-off refusal stopped", () => {
    beforeEach(() =>
      setUp(
        {
          needsAttention: true,
          needsYouReason: systemReasonOf(
            "start_failed",
            "Couldn't start a build task: no usable route for the m tier.",
            NOW,
            undefined,
            { start: { refusedBy: "routing", step: "build" } },
          ),
        },
        "ready",
      ),
    );

    it("GivenTheRouteStillFails_WhenPassed_ThenNothingStartsAndItStaysFlagged", async () => {
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.startCleared).toHaveBeenCalledWith(
        "ai",
        expect.objectContaining({ id: ticket.id }),
        { refusedBy: "routing", step: "build" },
      );
      expect(runs.start).not.toHaveBeenCalled();
      expect((await current()).needsAttention).toBe(true);
    });

    it("GivenTheSettingsWereFixed_WhenPassed_ThenItStartsOnceLoggedWithUndo", async () => {
      runs.startCleared.mockResolvedValue(true);
      const [action] = await routine.pass("ai", 5);
      expect(runs.start).toHaveBeenCalledWith("ai", ticket.id, "build");
      expect(action).toMatchObject({
        kind: "retry_start",
        runId: "run2",
        reason: expect.stringContaining("now one resolves"),
        restore: { stage: "ready", needsYouReason: { cause: "start_failed" } },
      });
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).toHaveBeenCalledTimes(1);
      await autopilot.undo("ai", action!.id, OWNER);
      expect(runs.cancelForTicket).toHaveBeenCalled();
      expect((await current()).needsYouReason).toMatchObject({
        cause: "start_failed",
        start: { refusedBy: "routing" },
      });
    });

    it("GivenTheCheckFails_WhenPassed_ThenItReadsAsNotClearedAndNothingStarts", async () => {
      runs.startCleared.mockRejectedValue(new Error("store down"));
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).not.toHaveBeenCalled();
    });

    it("GivenACapRefusesTheClearedRetry_WhenPassed_ThenTheAttemptCountsAndTheFlagSaysCap", async () => {
      runs.startCleared.mockResolvedValue(true);
      runs.start.mockRejectedValue(new DomainError("spend_cap", "the spend cap is reached"));
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect((await autopilot.view("ai")).actions).toHaveLength(1);
      expect((await current()).needsYouReason).toMatchObject({
        start: { refusedBy: "cap", step: "build" },
      });
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).toHaveBeenCalledTimes(1);
    });

    it("GivenTheClearedRetryIsRefusedForNoneOfTheFive_WhenPassedAgain_ThenItIsNotStartedAgain", async () => {
      runs.startCleared.mockResolvedValue(true);
      runs.start.mockRejectedValue(new DomainError("invalid_repo", "the repo is gone"));
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect((await autopilot.view("ai")).actions).toHaveLength(1);
      const reason = (await current()).needsYouReason;
      expect(reason).toMatchObject({ cause: "start_failed", startRecorded: true });
      expect(reason).not.toHaveProperty("start");
      expect(queue.queued.size).toBe(0);
      clock += 2 * DAY;
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).toHaveBeenCalledTimes(1);
    });

    it("GivenBuildsOffRefusesTheClearedRetry_WhenPassedAgain_ThenTheAttemptCountsAndTheFlagSaysBuildsOff", async () => {
      runs.startCleared.mockResolvedValue(true);
      runs.start.mockRejectedValue(new BuildsOff("AI"));
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect((await current()).needsYouReason).toMatchObject({
        start: { refusedBy: "builds_off", step: "build" },
      });
      clock += 60 * 60_000;
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect(runs.start).toHaveBeenCalledTimes(1);
    });
  });

  describe("Do all (AI-925)", () => {
    beforeEach(() =>
      setUp(
        {
          needsAttention: true,
          needsYouReason: systemReasonOf("start_failed", LIMIT_NOTE, FLAGGED_AT),
        },
        "ready",
      ),
    );

    it("GivenAutopilotIsOff_WhenAndyAsks_ThenItStartsAgainLoggedAsHisWithUndo", async () => {
      await tracker.updateProject("ai", { autopilot: false });
      const result = await routine.actNow("ai", ticket.id, OWNER);
      expect(result).toMatchObject({
        outcome: "done",
        action: { kind: "retry_start", askedBy: OWNER, runId: "run2" },
      });
      const view = await autopilot.view("ai");
      // His click isn't Autopilot's: its daily cap is untouched.
      expect(view.lastDay).toBe(0);
      expect(view.actions[0]?.askedBy).toBe(OWNER);
      if (result.outcome !== "done") throw new Error("not done");
      await autopilot.undo("ai", result.action.id, OWNER);
      expect(runs.cancelForTicket).toHaveBeenCalled();
      expect((await current()).needsAttention).toBe(true);
    });

    it("GivenTheDailyCapIsUsed_WhenAndyAsks_ThenItStillActs", async () => {
      await store.update("ai", () => ({
        state: {
          actions: Array.from({ length: AUTOPILOT_LIMITS.perDay }, (_, i) => ({
            id: `a${i}`,
            projectId: "ai",
            kind: "move_to_done" as const,
            subject: { type: "ticket" as const, id: `other${i}`, title: "AI-9: Other" },
            reason: "Moved.",
            at: NOW.toISOString(),
            pullRequest: null,
            undoneAt: null,
            undoneBy: null,
          })),
        },
        result: null,
      }));
      expect((await routine.actNow("ai", ticket.id, OWNER)).outcome).toBe("done");
    });

    it("GivenAutopilotAlreadyRetriedThisFlag_WhenAndyAsks_ThenItIsSkippedAsActedAlready", async () => {
      await routine.pass("ai", 5);
      await setUp(
        {
          needsAttention: true,
          needsYouReason: systemReasonOf("start_failed", LIMIT_NOTE, FLAGGED_AT),
        },
        null,
      );
      expect(await routine.actNow("ai", ticket.id, OWNER)).toEqual({
        outcome: "skipped",
        why: "acted_already",
      });
    });

    it("GivenGitHubRefusesTheStart_WhenAndyAsks_ThenTheRowFailsWithTheError", async () => {
      runs.start.mockRejectedValueOnce(new DomainError("dispatch_failed", "limit again"));
      expect(await routine.actNow("ai", ticket.id, OWNER)).toEqual({
        outcome: "failed",
        error: "limit again",
      });
    });
  });

  describe("a not-ready ticket in Up next", () => {
    beforeEach(() =>
      setUp(
        {
          size: "M",
          upNextRank: "m",
          upNextAt: FLAGGED_AT.toISOString(),
          needsAttention: true,
          needsYouReason: systemReasonOf("not_ready", "Misses things.", FLAGGED_AT),
        },
        null,
      ),
    );

    it("GivenNoHeldQuestions_WhenPassed_ThenRefineStartsToldWhatTheChecklistMisses", async () => {
      const [action] = await routine.pass("ai", 5);
      expect(runs.start).toHaveBeenCalledWith("ai", ticket.id, "refine");
      expect(action).toMatchObject({
        kind: "refine_again",
        restore: { stage: "backlog", fields: { acceptanceCriteria: ["It works"], size: "M" } },
      });
      const sent = (await current()).sentBackReason ?? "";
      expect(sent.startsWith(READY_REPAIR_PREFIX)).toBe(true);
      expect(sent).toContain("size justification");
      expect(sent).toContain("the system shall");
      expect(isReadyRepair(sent, "run2")).toBe(true);
    });

    it("GivenTheStartIsRefused_WhenPassed_ThenTheSentBackReasonIsPutBack", async () => {
      runs.start.mockRejectedValueOnce(new Error("refine cap"));
      expect(await routine.pass("ai", 5)).toEqual([]);
      expect((await current()).sentBackReason).toBeNull();
    });

    it("GivenRefineRewroteItAndMovedItToReady_WhenUndone_ThenFieldsFlagAndUpNextComeBack", async () => {
      const [action] = await routine.pass("ai", 5);
      active = [];
      await tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: {
            acceptanceCriteria: ["WHEN used, the app shall work."],
            sizeReason: "Small.",
            sentBackReason: null,
          },
          stage: { to: "ready", forced: true, reason: null },
        },
        "system",
      );
      await autopilot.undo("ai", action!.id, OWNER);
      const after = await current();
      expect(after.stage).toBe("backlog");
      expect(after.upNextRank).not.toBeNull();
      expect(after.acceptanceCriteria).toEqual(["It works"]);
      expect(after.sizeReason).toBeNull();
      expect(after.needsYouReason).toMatchObject({ cause: "not_ready" });
      // Undone: Autopilot leaves it to Andy from now on.
      expect(await routine.pass("ai", 5)).toEqual([]);
    });

    it("GivenItWasBuiltSince_WhenUndone_ThenUndoIsRefused", async () => {
      const [action] = await routine.pass("ai", 5);
      await tracker.updateTicket(
        "ai",
        ticket.id,
        { stage: { to: "in_progress", forced: true, reason: null } },
        "system",
      );
      await expect(autopilot.undo("ai", action!.id, OWNER)).rejects.toThrow(/moved on/);
    });
  });
});
