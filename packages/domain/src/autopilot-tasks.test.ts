import {
  InMemoryAutopilotLog,
  InMemoryWorkTracker,
  type QuotaStatus,
  type Run,
  type RunNeedsYouReason,
  type Ticket,
  type WeekOutcomes,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_ASK_TEXT, AUTOPILOT_LIMITS, Autopilot } from "./autopilot";
import { AutopilotTasks, REASONLESS_CLEARED, isReasonless } from "./autopilot-tasks";
import {
  NO_CHANGE_SENT_BACK,
  TIMEOUT_SENT_BACK,
  failedTaskChoice,
  type TaskContext,
} from "./autopilot-task-choice";
import { MOVE_REASON, moveChoice } from "./autopilot-moves";
import { autopilotDigest, autopilotDigestLine } from "./autopilot-digest";
import { whyContext, whyYouReason } from "./autopilot-why";
import { CAUSE_RULES, systemReasonOf } from "./needs-you-reason";
import { ToleranceGuard } from "./tolerance-guard";
import { LEGACY_PLAN_TEXT } from "./legacy-plan-flags";
import { NO_PULL_REQUEST_ERROR } from "./runs";
import { MAX_RUN_ATTEMPTS } from "./watchdog";
import { TicketService } from "./tickets";

const FAILED_AT = "2026-12-10T10:00:00.000Z";
const NOW = new Date("2026-12-10T12:00:00.000Z");
const OWNER = "user:u1";

function reason(over: Partial<RunNeedsYouReason> = {}): RunNeedsYouReason {
  return {
    kind: "task_failed",
    step: "build",
    runId: "run1",
    reason: "Checks failed.",
    logUrl: null,
    at: FAILED_AT,
    failure: { cause: "checks_failed", evidence: "pnpm test failed", platform: false },
    ...over,
  };
}

/** A flagged ticket, as the rule reads it. */
function flagged(over: Partial<Ticket> = {}): Ticket {
  return {
    id: "t1",
    key: "AI-1",
    title: "Thing",
    stage: "in_progress",
    archived: false,
    needsAttention: true,
    needsYouReason: reason(),
    sentBackReason: null,
    ...over,
  } as Ticket;
}

const ctx: TaskContext = {
  enabled: true,
  undone: new Set(),
  lastDay: 0,
  restartedToday: new Set(),
  sentBack: new Set(),
  change: { kind: "main_commit", at: NOW },
  autoRefine: true,
};

describe("failedTaskChoice", () => {
  it("GivenAFailedBuildAndAChangeAfterIt_WhenChosen_ThenItRestarts", () => {
    expect(failedTaskChoice(flagged(), null, ctx)).toEqual({
      act: true,
      kind: "restart_task",
      reason:
        "Started the build task again: a commit landed on the project's main branch after it failed.",
    });
  });

  it.each([
    ["no change", flagged(), { ...ctx, change: null }],
    [
      "a change before the failure",
      flagged(),
      { ...ctx, change: { kind: "deploy", at: new Date("2026-12-10T09:00:00.000Z") } },
    ],
    [
      "a platform failure",
      flagged({
        needsYouReason: reason({
          failure: { cause: "sandbox_blocked", evidence: "x", platform: true },
        }),
      }),
      ctx,
    ],
    ["a lost task", flagged({ needsYouReason: reason({ kind: "task_lost" }) }), ctx],
    ["a sync task", flagged({ needsYouReason: reason({ step: "sync" }) }), ctx],
    ["a cancelled ticket", flagged({ stage: "cancelled" }), ctx],
    ["an unflagged ticket", flagged({ needsAttention: false }), ctx],
    // AI-901: a failed fix for a red default branch stays Andy's, pinned first.
    ["a halting fix ticket", flagged({ title: "Fix main: ci is red" }), ctx],
  ] as const)("GivenNotAutopilotsItem_%s_WhenChosen_ThenNull", (_, ticket, c) => {
    expect(failedTaskChoice(ticket, null, c)).toBeNull();
  });

  it.each([
    ["off", { ...ctx, enabled: false }],
    ["undone", { ...ctx, undone: new Set(["t1"]) }],
    ["restarted_once", { ...ctx, restartedToday: new Set(["t1"]) }],
    ["daily_cap", { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
  ] as const)("GivenARestartAutopilotMustLeave_WhenChosen_ThenItAsksWith%s", (why, c) => {
    expect(failedTaskChoice(flagged(), null, c)).toEqual({ act: false, why });
    expect(AUTOPILOT_ASK_TEXT[why]).toMatch(/\.$/);
  });

  it("GivenANoChangeManualUpdateThatIsDone_WhenChosen_ThenItEndsWithoutAChange", () => {
    const choice = failedTaskChoice(flagged(), { catchUpDone: true }, { ...ctx, change: null });
    expect(choice).toMatchObject({ act: true, kind: "end_no_change" });
  });

  it("GivenANoChangeManualUpdateItsBuildSaidIsPresent_WhenChosen_ThenItEndsWithThatReason", () => {
    const choice = failedTaskChoice(
      flagged({ sentBackReason: "earlier" }),
      { catchUpDone: false, alreadyPresent: "ci.yml already runs it." },
      { ...ctx, change: null, autoRefine: false },
    );
    expect(choice).toMatchObject({ act: true, kind: "end_no_change" });
    expect(choice?.act && choice.reason).toMatch(/already present.*ci\.yml already runs it\.$/);
    expect(
      failedTaskChoice(
        flagged(),
        { catchUpDone: null, alreadyPresent: "x" },
        {
          ...ctx,
          enabled: false,
        },
      ),
    ).toEqual({ act: false, why: "off" });
  });

  it("GivenAnyOtherNoChangeBuild_WhenChosen_ThenItGoesBackToRefineOnce", () => {
    expect(failedTaskChoice(flagged(), { catchUpDone: null }, ctx)).toMatchObject({
      act: true,
      kind: "send_back_no_change",
    });
    expect(
      failedTaskChoice(flagged(), { catchUpDone: false }, { ...ctx, sentBack: new Set(["t1"]) }),
    ).toEqual({
      act: false,
      why: "sent_back_once",
    });
    expect(
      failedTaskChoice(flagged({ sentBackReason: "earlier" }), { catchUpDone: null }, ctx),
    ).toEqual({
      act: false,
      why: "sent_back_once",
    });
    // Without auto-refine nothing would pick it up: it stays Andy's as before.
    expect(
      failedTaskChoice(flagged(), { catchUpDone: null }, { ...ctx, autoRefine: false }),
    ).toBeNull();
  });
});

describe("failedTaskChoice on quota and timeout (AI-869)", () => {
  const quotaFlag = flagged({
    needsYouReason: reason({
      failure: { cause: "quota", evidence: "usage limit reached", platform: false },
    }),
  });
  const timedOut = { noChange: null, timedOutTwice: true };

  it("GivenAQuotaFailureAndTheQuotaReset_WhenChosen_ThenItRestartsWithoutAChange", () => {
    const choice = failedTaskChoice(quotaFlag, null, {
      ...ctx,
      change: null,
      quotaReset: (at) => at.toISOString() === FAILED_AT,
    });
    expect(choice).toEqual({
      act: true,
      kind: "restart_task",
      reason:
        "Started the build task again: it stopped at the usage limit, and the quota reading shows the limit reset.",
    });
  });

  it("GivenAQuotaFailureAndNoReset_WhenAChangeComes_ThenItKeepsWaiting", () => {
    expect(failedTaskChoice(quotaFlag, null, { ...ctx, quotaReset: () => false })).toBeNull();
    expect(failedTaskChoice(quotaFlag, null, ctx)).toBeNull();
  });

  it("GivenAQuotaRestartToday_WhenTheQuotaResetsAgain_ThenItAsksWithRestartedOnce", () => {
    const c = { ...ctx, quotaReset: () => true, restartedToday: new Set(["t1"]) };
    expect(failedTaskChoice(quotaFlag, null, c)).toEqual({ act: false, why: "restarted_once" });
  });

  it("GivenABuildThatTimedOutTwice_WhenChosen_ThenItGoesBackToRefineOnce", () => {
    const flag = flagged({
      needsYouReason: reason({
        failure: { cause: "timeout", evidence: "passed its deadline", platform: false },
      }),
    });
    expect(failedTaskChoice(flag, timedOut, { ...ctx, change: null })).toMatchObject({
      act: true,
      kind: "send_back_timeout",
    });
    expect(failedTaskChoice(flag, timedOut, { ...ctx, timeoutSentBack: new Set(["t1"]) })).toEqual({
      act: false,
      why: "sent_back_once",
    });
    expect(failedTaskChoice(flag, timedOut, { ...ctx, enabled: false })).toEqual({
      act: false,
      why: "off",
    });
    expect(failedTaskChoice(flag, timedOut, { ...ctx, autoRefine: false })).toBeNull();
    expect(TIMEOUT_SENT_BACK.length).toBeLessThanOrEqual(300);
  });
});

describe("moveChoice", () => {
  const stuck = (over: Partial<Ticket> = {}) =>
    flagged({
      stage: "verifying",
      needsYouReason: systemReasonOf("verifying_stuck", "Stuck.", NOW),
      ...over,
    });

  it.each(["verifying_stuck", "verifying_moved_by_hand", "verify_cap"] as const)(
    "GivenAVerifyingTicketFlagged%s_WhenChosen_ThenItMovesToDone",
    (cause) => {
      const ticket = stuck({ needsYouReason: systemReasonOf(cause, "x", NOW) });
      expect(moveChoice(ticket, ctx)).toEqual({
        act: true,
        kind: "move_to_done",
        reason: MOVE_REASON[cause],
      });
    },
  );

  it("GivenAHaltingFixTicketStuckInVerifying_WhenChosen_ThenNotAutopilots", () => {
    expect(moveChoice(stuck({ title: "Fix deploy: deploy failed" }), ctx)).toBeNull();
  });

  it("GivenAReasonlessFlagOnAHaltingFixTicket_WhenChecked_ThenNotReasonless", () => {
    expect(isReasonless(flagged({ needsYouReason: null }))).toBe(true);
    expect(isReasonless(flagged({ needsYouReason: null, title: "Fix main: ci" }))).toBe(false);
  });

  it("GivenATodoFlag_WhenChosen_ThenItStaysAndysAsAHandStep", () => {
    const todo = flagged({
      stage: "backlog",
      needsYouReason: systemReasonOf("todo", "Grant it.", NOW),
    });
    expect(moveChoice(todo, ctx)).toEqual({ act: false, why: "hand_step" });
  });

  it.each([
    ["off", { ...ctx, enabled: false }],
    ["undone", { ...ctx, undone: new Set(["t1"]) }],
    ["daily_cap", { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay }],
  ] as const)("GivenAMoveAutopilotMustLeave_WhenChosen_ThenItAsksWith%s", (why, c) => {
    expect(moveChoice(stuck(), c)).toEqual({ act: false, why });
  });

  it.each([
    ["a failed task", flagged()],
    ["a verifying flag that left Verifying", stuck({ stage: "in_progress" })],
    [
      "a flag whose action isn't a move",
      stuck({ needsYouReason: systemReasonOf("verify_failed", "x", NOW) }),
    ],
  ] as const)("GivenNotAMoveFlag_%s_WhenChosen_ThenNull", (_, ticket) => {
    expect(moveChoice(ticket, ctx)).toBeNull();
  });
});

describe("AutopilotTasks", () => {
  let clock: number;
  let tracker: InMemoryWorkTracker;
  let store: InMemoryAutopilotLog;
  let failedRun: Partial<Run>;
  let active: Partial<Run>[];
  let runs: {
    start: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    activeForTicket: ReturnType<typeof vi.fn>;
    cancelForTicket: ReturnType<typeof vi.fn>;
  };
  let catchUpDone: boolean | null;
  let manualUpdate: boolean;
  let tasks: AutopilotTasks;
  let autopilot: Autopilot;
  let ticket: Ticket;

  const now = () => new Date(clock);

  async function flag(r: RunNeedsYouReason = reason({ runId: "run1" })): Promise<void> {
    await tracker.updateTicket(
      "ai",
      ticket.id,
      { fields: { needsAttention: true, needsYouReason: r } },
      "system",
    );
  }

  const current = async () => (await tracker.getTicket("ai", ticket.id))!;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    clock = NOW.getTime();
    tracker = new InMemoryWorkTracker(now);
    await tracker.createProject({ name: "Andy", key: "AI", repos: ["o/r"] });
    ticket = await tracker.createTicket("ai", { type: "feature", title: "Thing" }, OWNER);
    await tracker.updateTicket(
      "ai",
      ticket.id,
      { stage: { to: "in_progress", forced: true, reason: null } },
      OWNER,
    );
    await flag();
    store = new InMemoryAutopilotLog();
    failedRun = { id: "run1", step: "build", error: "Checks failed.", branch: "ai-1/x" };
    active = [];
    catchUpDone = null;
    manualUpdate = false;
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
      get: vi.fn(async () => failedRun),
      activeForTicket: vi.fn(async () => active),
      cancelForTicket: vi.fn(async () => {
        active = [];
        return [];
      }),
    };
    const tickets = new TicketService(tracker, null, null, now);
    tasks = new AutopilotTasks(
      tracker,
      store,
      runs as unknown as ConstructorParameters<typeof AutopilotTasks>[2],
      tickets,
      { doneFor: async () => catchUpDone, isManualUpdate: async () => manualUpdate },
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
    autopilot.onTicketUndo((p, a, actor) => tasks.putBack(p, a, actor));
  });
  afterEach(() => vi.restoreAllMocks());

  it("GivenAFailedTaskAndACommitOnMain_WhenPassed_ThenItRestartsOnceLoggedWithTheTask", async () => {
    const [action] = await tasks.pass("ai", "main_commit");
    expect(runs.start).toHaveBeenCalledWith("ai", ticket.id, "build");
    expect(action).toMatchObject({
      kind: "restart_task",
      runId: "run2",
      subject: { type: "ticket", id: ticket.id, title: "AI-1: Thing" },
    });
    expect((await autopilot.view("ai")).actions).toHaveLength(1);
    const comments = (await tracker.listEvents("ai", ticket.id)).filter(
      (e) => e.kind === "comment",
    );
    expect(comments.at(-1)?.body).toContain("Autopilot: Started the build task again");
  });

  it("GivenTheRestartFailedAgain_WhenTheTaskEnds_ThenTheTicketSaysWhyOnceAndIsNotRestartedToday", async () => {
    await tasks.pass("ai", "main_commit");
    clock += 60_000;
    await flag(reason({ runId: "run3", at: now().toISOString() }));
    clock += 60_000;
    await tasks.pass("ai", null);
    await tasks.pass("ai", null);
    const notes = (await tracker.listEvents("ai", ticket.id)).filter(
      (e) => e.kind === "comment" && e.body?.includes(AUTOPILOT_ASK_TEXT.restarted_once),
    );
    expect(notes).toHaveLength(1);
    expect(await tasks.pass("ai", "deploy")).toEqual([]);
    expect(runs.start).toHaveBeenCalledTimes(1);
    expect((await current()).needsAttention).toBe(true);
  });

  it("GivenTheStartIsRefused_WhenPassed_ThenTheSlotIsGivenBackAndTheTicketStaysFlagged", async () => {
    runs.start.mockRejectedValueOnce(new Error("build cap"));
    expect(await tasks.pass("ai", "main_commit")).toEqual([]);
    expect((await autopilot.view("ai")).actions).toEqual([]);
    expect((await current()).needsAttention).toBe(true);
  });

  it("GivenTheCommentFailsAfterTheStart_WhenPassed_ThenTheRestartStaysLoggedWithUndo", async () => {
    vi.spyOn(tracker, "addComment").mockRejectedValueOnce(new Error("tracker blip"));
    const [action] = await tasks.pass("ai", "main_commit");
    expect(action?.runId).toBe("run2");
    expect((await autopilot.view("ai")).actions).toMatchObject([{ runId: "run2" }]);
  });

  it("GivenADeployThatFinishedBeforeTheFailure_WhenPassed_ThenNothingRestarts", async () => {
    expect(await tasks.pass("ai", "deploy", new Date("2026-12-10T09:00:00.000Z"))).toEqual([]);
    expect(runs.start).not.toHaveBeenCalled();
  });

  it("GivenAutopilotOff_WhenPassed_ThenNothingStarts", async () => {
    await tracker.updateProject("ai", { autopilot: false });
    expect(await tasks.pass("ai", "main_commit")).toEqual([]);
    expect(runs.start).not.toHaveBeenCalled();
  });

  it("GivenAnUndoWhileTheRestartRuns_WhenUndone_ThenTheTaskIsCancelledAndTheFlagIsBack", async () => {
    const [action] = await tasks.pass("ai", "main_commit");
    await autopilot.undo("ai", action!.id, OWNER);
    expect(runs.cancelForTicket).toHaveBeenCalledWith("ai", ticket.id);
    expect(await current()).toMatchObject({
      needsAttention: true,
      needsYouReason: { runId: "run1" },
    });
    // Never restarted again after Andy's Undo.
    expect(await tasks.pass("ai", "deploy")).toEqual([]);
  });

  it("GivenTheRestartEnded_WhenUndone_ThenUndoIsRefused", async () => {
    const [action] = await tasks.pass("ai", "main_commit");
    active = [];
    await expect(autopilot.undo("ai", action!.id, OWNER)).rejects.toThrow(/already ended/);
    expect((await autopilot.view("ai")).actions[0]?.undoneAt).toBeNull();
  });

  describe("a build that found nothing to change", () => {
    beforeEach(async () => {
      failedRun = { id: "run1", step: "build", error: NO_PULL_REQUEST_ERROR, branch: null };
      await flag(
        reason({
          reason: NO_PULL_REQUEST_ERROR,
          failure: { cause: "result_rejected", evidence: NO_PULL_REQUEST_ERROR, platform: false },
        }),
      );
    });

    it("GivenADoneManualUpdate_WhenATaskEnds_ThenItMovesToDone", async () => {
      catchUpDone = true;
      const [action] = await tasks.pass("ai", null);
      expect(action?.kind).toBe("end_no_change");
      expect(await current()).toMatchObject({ stage: "done", needsAttention: false });
      await autopilot.undo("ai", action!.id, OWNER);
      expect(await current()).toMatchObject({ stage: "in_progress", needsAttention: true });
    });

    it("GivenTwoPassesAtOnce_WhenBothSeeTheDoneManualUpdate_ThenItIsEndedOnce", async () => {
      catchUpDone = true;
      const [a, b] = await Promise.all([tasks.pass("ai", null), tasks.pass("ai", "main_commit")]);
      expect([...a, ...b]).toHaveLength(1);
      expect((await autopilot.view("ai")).actions).toHaveLength(1);
      expect(await current()).toMatchObject({ stage: "done", needsAttention: false });
    });

    it("GivenAnyOther_WhenATaskEnds_ThenItGoesBackToRefineWithThatReasonOnce", async () => {
      const [action] = await tasks.pass("ai", null);
      expect(action?.kind).toBe("send_back_no_change");
      const t = await current();
      expect(t).toMatchObject({
        stage: "backlog",
        needsAttention: false,
        sentBackReason: NO_CHANGE_SENT_BACK,
      });
      expect(t.upNextRank).not.toBeNull();
      expect(runs.start).not.toHaveBeenCalled();
    });

    it("GivenABuildThatPushedABranch_WhenATaskEnds_ThenItIsLeftForAndy", async () => {
      failedRun = { ...failedRun, branch: "ai-1/x" };
      expect(await tasks.pass("ai", null)).toEqual([]);
    });

    describe("whose build said the change is already present (AI-1056)", () => {
      const said = "Already present: vitest.config.ts already sets isolate: false.";

      beforeEach(() => {
        failedRun = { ...failedRun, summary: said };
        catchUpDone = false;
      });

      it("GivenAManualUpdate_WhenATaskEnds_ThenItMovesToDoneWithTheReasonAsAComment", async () => {
        manualUpdate = true;
        const comment = vi.spyOn(tracker, "addComment");
        const [action] = await tasks.pass("ai", null);
        expect(action?.kind).toBe("end_no_change");
        expect(action?.reason).toContain("vitest.config.ts already sets isolate: false.");
        expect(await current()).toMatchObject({
          stage: "done",
          needsAttention: false,
          needsYouReason: null,
        });
        expect(comment).toHaveBeenCalledWith(
          "ai",
          ticket.id,
          expect.stringContaining("the manual update is already present"),
          expect.anything(),
        );
        expect(runs.start).not.toHaveBeenCalled();
      });

      it("GivenAManualUpdateThatPushedABranch_WhenATaskEnds_ThenItKeepsItsFlag", async () => {
        manualUpdate = true;
        failedRun = { ...failedRun, branch: "ai-1/x" };
        expect(await tasks.pass("ai", null)).toEqual([]);
        expect(await current()).toMatchObject({ stage: "in_progress", needsAttention: true });
      });

      it("GivenAManualUpdateWhoseBuildStoppedForPackages_WhenATaskEnds_ThenItKeepsItsFlag", async () => {
        manualUpdate = true;
        const error = "It stopped: it needs packages the repo doesn't have (zod).";
        failedRun = { ...failedRun, error };
        await flag(reason({ reason: error }));
        expect(await tasks.pass("ai", null)).toEqual([]);
        expect(await current()).toMatchObject({ stage: "in_progress", needsAttention: true });
      });

      it("GivenATicketNotFromTheManualUpdateLedger_WhenATaskEnds_ThenItGoesBackToRefineAsToday", async () => {
        const [action] = await tasks.pass("ai", null);
        expect(action?.kind).toBe("send_back_no_change");
        expect(await current()).toMatchObject({
          stage: "backlog",
          sentBackReason: NO_CHANGE_SENT_BACK,
        });
      });
    });
  });

  describe("a task that stopped at the usage limit (AI-869)", () => {
    const status = (over: Partial<QuotaStatus["windows"][number]>): QuotaStatus => ({
      provider: "claude-sub",
      warnPct: 70,
      pausePct: 80,
      level: over.level ?? "ok",
      windows: [
        {
          window: "5h",
          freshness: "fresh",
          level: "ok",
          usedPct: 10,
          resetsAt: null,
          takenAt: null,
          source: "x",
          ...over,
        },
      ],
    });
    const quotaFailure = (over: Partial<RunNeedsYouReason> = {}) =>
      reason({
        failure: { cause: "quota", evidence: "usage limit reached", platform: false },
        ...over,
      });
    let quota: QuotaStatus;
    let queued: unknown[];

    beforeEach(async () => {
      await flag(quotaFailure());
      queued = [];
      tasks.watchQuota(async () => quota, {
        scheduleCheck: async (c) => {
          queued.push(c);
          return "scheduled";
        },
      });
    });

    it("GivenTheLimitStillHeld_WhenPassed_ThenItWaitsAndQueuesAPassAfterTheReset", async () => {
      quota = status({ level: "pause", usedPct: 100, resetsAt: "2026-12-10T14:00:00.000Z" });
      expect(await tasks.pass("ai", "deploy")).toEqual([]);
      expect(runs.start).not.toHaveBeenCalled();
      expect(queued).toEqual([
        { kind: "autopilot_retry", projectId: "ai", at: "2026-12-10T14:01:00.000Z" },
      ]);
    });

    it("GivenTheResetPassed_WhenPassed_ThenItStartsOnceAndNotAgainThatDay", async () => {
      quota = status({
        freshness: "stale",
        level: "unknown",
        resetsAt: "2026-12-10T11:00:00.000Z",
      });
      const [action] = await tasks.pass("ai", null);
      expect(action).toMatchObject({ kind: "restart_task", runId: "run2" });
      expect(runs.start).toHaveBeenCalledWith("ai", ticket.id, "build");
      // It fails on the limit again: flagged with the cause, and left to Andy that day.
      clock += 60_000;
      await flag(quotaFailure({ runId: "run3", at: now().toISOString() }));
      clock += 60 * 60_000;
      quota = status({ takenAt: now().toISOString() });
      expect(await tasks.pass("ai", null)).toEqual([]);
      expect(runs.start).toHaveBeenCalledTimes(1);
      expect(await current()).toMatchObject({
        needsAttention: true,
        needsYouReason: { failure: { cause: "quota" } },
      });
    });
  });

  describe("a build that timed out on both attempts (AI-869)", () => {
    const timeoutFailure = (over: Partial<RunNeedsYouReason> = {}) =>
      reason({
        failure: { cause: "timeout", evidence: "passed its deadline", platform: false },
        ...over,
      });

    beforeEach(async () => {
      failedRun = {
        id: "run1",
        step: "build",
        attempt: MAX_RUN_ATTEMPTS,
        failure: { cause: "timeout", evidence: "passed its deadline", platform: false },
        branch: "ai-1/x",
      };
      await flag(timeoutFailure());
    });

    it("GivenAutoRefineOn_WhenATaskEnds_ThenItGoesBackToUpNextOnceWithUndo", async () => {
      const [action] = await tasks.pass("ai", null);
      expect(action?.kind).toBe("send_back_timeout");
      expect(await current()).toMatchObject({
        stage: "backlog",
        needsAttention: false,
        sentBackReason: TIMEOUT_SENT_BACK,
      });
      expect(runs.start).not.toHaveBeenCalled();
      await autopilot.undo("ai", action!.id, OWNER);
      expect(await current()).toMatchObject({
        stage: "in_progress",
        needsAttention: true,
        upNextRank: null,
      });
    });

    it("GivenItWasSentBackOnce_WhenItTimesOutTwiceAgain_ThenItStaysFlaggedWithTheCause", async () => {
      await tasks.pass("ai", null);
      await tracker.updateTicket(
        "ai",
        ticket.id,
        { stage: { to: "in_progress", forced: true, reason: null } },
        OWNER,
      );
      clock += 60_000;
      await flag(timeoutFailure({ runId: "run3", at: now().toISOString() }));
      expect(await tasks.pass("ai", "deploy")).toEqual([]);
      expect(await current()).toMatchObject({
        stage: "in_progress",
        needsAttention: true,
        needsYouReason: { failure: { cause: "timeout" } },
      });
    });

    it("GivenItsFirstAttempt_WhenATaskEnds_ThenItIsNotSentBack", async () => {
      failedRun = { ...failedRun, attempt: 1 };
      expect(await tasks.pass("ai", null)).toEqual([]);
    });
  });

  describe("a flag whose only action is a move to Done", () => {
    beforeEach(async () => {
      await tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: systemReasonOf("verifying_stuck", "Stuck.", now()),
          },
          stage: { to: "verifying", forced: true, reason: null },
        },
        OWNER,
      );
    });

    it("GivenAutopilotOn_WhenPassed_ThenItMovesToDoneLoggedAndUndoMovesItBack", async () => {
      const [action] = await tasks.pass("ai", null);
      expect(action).toMatchObject({ kind: "move_to_done", reason: MOVE_REASON.verifying_stuck });
      expect(await current()).toMatchObject({ stage: "done", needsAttention: false });
      await autopilot.undo("ai", action!.id, OWNER);
      expect(await current()).toMatchObject({
        stage: "verifying",
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "verifying_stuck" },
      });
      // Never moved again after Andy's Undo.
      expect(await tasks.pass("ai", "deploy")).toEqual([]);
    });

    it("GivenTwoPassesAtOnce_WhenBothSeeIt_ThenItMovesOnce", async () => {
      const [a, b] = await Promise.all([tasks.pass("ai", null), tasks.pass("ai", "deploy")]);
      expect([...a, ...b]).toHaveLength(1);
      expect((await autopilot.view("ai")).actions).toHaveLength(1);
    });

    it("GivenAutopilotOff_WhenAndyAsksWithDoAll_ThenItMovesLoggedAsHisAndUndoesLikeAutopilots", async () => {
      await tracker.updateProject("ai", { autopilot: false });
      const result = await tasks.moveNow("ai", ticket.id, OWNER);
      expect(result).toMatchObject({
        outcome: "done",
        action: { kind: "move_to_done", askedBy: OWNER },
      });
      expect(await current()).toMatchObject({ stage: "done", needsAttention: false });
      expect((await autopilot.view("ai")).lastDay).toBe(0);
      if (result.outcome !== "done") throw new Error("not done");
      await autopilot.undo("ai", result.action.id, OWNER);
      expect(await current()).toMatchObject({ stage: "verifying", needsAttention: true });
      // His Undo put the flag back as it was: a second Do all moves it again; Autopilot doesn't.
      expect(await tasks.pass("ai", null)).toEqual([]);
      expect(await tasks.moveNow("ai", ticket.id, OWNER)).toMatchObject({ outcome: "done" });
      expect(await tasks.moveNow("ai", ticket.id, OWNER)).toEqual({
        outcome: "skipped",
        why: "acted_already",
      });
    });

    it("GivenAutopilotOff_WhenPassed_ThenItStaysFlagged", async () => {
      await tracker.updateProject("ai", { autopilot: false });
      expect(await tasks.pass("ai", null)).toEqual([]);
      expect(await current()).toMatchObject({ stage: "verifying", needsAttention: true });
    });
    it("GivenANoPrTicketFlaggedInReview_WhenPassed_ThenDoneAndUndoPutsItBackInReview", async () => {
      // AI-1012: a ticket with no PR waiting in Ready for review.
      await tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: { needsYouReason: systemReasonOf("review_no_pr", "No PR.", now()) },
          stage: { to: "ready_for_review", forced: true, reason: null },
        },
        OWNER,
      );
      const [action] = await tasks.pass("ai", null);
      expect(action).toMatchObject({ kind: "move_to_done", reason: MOVE_REASON.review_no_pr });
      expect(await current()).toMatchObject({ stage: "done", needsAttention: false });
      await autopilot.undo("ai", action!.id, OWNER);
      expect(await current()).toMatchObject({
        stage: "ready_for_review",
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "review_no_pr" },
      });
    });

    it("GivenANoPrFlagButAnOpenLinkedPr_WhenPassedOrAsked_ThenNotMovedAndTheFlagCleared", async () => {
      // AI-1327: a session PR (no agent task) was open while the ticket was flagged "no PR".
      await tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: { needsYouReason: systemReasonOf("review_no_pr", "No PR.", now()) },
          stage: { to: "ready_for_review", forced: true, reason: null },
        },
        OWNER,
      );
      await tracker.linkPullRequest(
        "ai",
        ticket.id,
        { number: 1213, url: "https://github.com/o/r/pull/1213", state: "open" },
        "system",
      );
      expect(await tasks.pass("ai", null)).toEqual([]);
      expect(await current()).toMatchObject({
        stage: "ready_for_review",
        needsAttention: false,
        needsYouReason: null,
      });
      expect((await autopilot.view("ai")).actions).toEqual([]);
    });

    it("GivenTheLinkedPrReadFails_WhenPassed_ThenThatTicketWaitsAndThePassGoesOn", async () => {
      await tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: { needsYouReason: systemReasonOf("review_no_pr", "No PR.", now()) },
          stage: { to: "ready_for_review", forced: true, reason: null },
        },
        OWNER,
      );
      vi.spyOn(tracker, "getLatestPullRequest").mockRejectedValueOnce(new Error("read failed"));
      expect(await tasks.pass("ai", null)).toEqual([]);
      expect(await current()).toMatchObject({ stage: "ready_for_review", needsAttention: true });
      expect(await tasks.moveNow("ai", ticket.id, OWNER)).toMatchObject({ outcome: "done" });
    });

    it("GivenANoPrFlagAndAnOpenLinkedPr_WhenAndyAsksWithDoAll_ThenSkippedAsHasOpenPr", async () => {
      await tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: { needsYouReason: systemReasonOf("review_no_pr", "No PR.", now()) },
          stage: { to: "ready_for_review", forced: true, reason: null },
        },
        OWNER,
      );
      await tracker.linkPullRequest(
        "ai",
        ticket.id,
        { number: 1220, url: "https://github.com/o/r/pull/1220", state: "open" },
        "system",
      );
      expect(await tasks.moveNow("ai", ticket.id, OWNER)).toEqual({
        outcome: "skipped",
        why: "has_open_pr",
      });
      expect(await current()).toMatchObject({ stage: "ready_for_review" });
    });
  });

  describe("a lowered-Tolerance row (AI-1412)", () => {
    const n = (value: number) => ({ value, gap: null });
    const crossed: WeekOutcomes = {
      cleanMergeShare: n(0.9),
      fixTasksPerPr: n(2.5),
      postDeployFailures: n(0),
      bugsFromMerged: { value: null, gap: "no_source" },
      reverts: n(0),
      readyToMergedHours: n(10),
      costPerMerged: n(3),
    };
    let guard: ToleranceGuard;
    let row: Ticket;
    const size = async () => (await tracker.getProject("ai"))!.autoBuildMaxSize;
    const theRow = async () => (await tracker.getTicket("ai", row.id))!;

    beforeEach(async () => {
      // Only the row waits: the shared ticket's failed task is cleared.
      await tracker.updateTicket(
        "ai",
        ticket.id,
        { fields: { needsAttention: false, needsYouReason: null } },
        "system",
      );
      await tracker.updateProject("ai", { autoBuildMaxSize: "M" });
      guard = new ToleranceGuard({
        tracker,
        outcomes: async () => ({ start: "2026-12-07T00:00:00.000Z", outcomes: crossed }),
        now,
      });
      await guard.pass();
      const rows = (await tracker.listTickets("ai", { needsAttention: true })).filter(
        (t) =>
          t.needsYouReason?.kind === "system" && t.needsYouReason.cause === "tolerance_lowered",
      );
      expect(rows).toHaveLength(1);
      row = rows[0]!;
      expect(await size()).toBe("S");
    });

    it("GivenAutopilotOn_WhenPassed_ThenTheRowMovesToDoneKeepingTheLowerToleranceAndTheDigestNamesIt", async () => {
      const why = whyContext(true, await store.get("ai"), now());
      expect(whyYouReason({ type: "ticket", ticket: row, openQuestions: 0 }, why)).toBe(
        "next_pass",
      );
      const [action, ...more] = await tasks.pass("ai", null);
      expect(more).toEqual([]);
      expect(action).toMatchObject({ kind: "move_to_done", subject: { id: row.id } });
      expect(await theRow()).toMatchObject({ stage: "done", needsAttention: false });
      // Never restored: the lower Tolerance stays.
      expect(await size()).toBe("S");
      const [news] = autopilotDigest("ai", (await store.get("ai"))!.actions, {
        from: new Date(clock - 60_000),
        to: new Date(clock + 60_000),
      });
      expect(autopilotDigestLine(news!)).toContain("from Size up to M to Size up to S");
    });

    it("GivenAndyUndoesTheMove_WhenUndone_ThenTheRowWaitsAgainWithItsRestoreButtonAndIsNotMovedAgain", async () => {
      const [action] = await tasks.pass("ai", null);
      await autopilot.undo("ai", action!.id, OWNER);
      const back = await theRow();
      expect(back).toMatchObject({
        stage: "backlog",
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "tolerance_lowered" },
      });
      expect(CAUSE_RULES.tolerance_lowered.action.kind).toBe("restore_tolerance");
      const why = whyContext(true, await store.get("ai"), now());
      expect(whyYouReason({ type: "ticket", ticket: back, openQuestions: 0 }, why)).toBe("undone");
      expect(await tasks.pass("ai", null)).toEqual([]);
      // Restore still works on the row after the Undo.
      await guard.restore("ai", row.id, OWNER);
      expect(await size()).toBe("M");
    });

    it("GivenAutopilotOff_WhenPassed_ThenTheRowWaits", async () => {
      await tracker.updateProject("ai", { autopilot: false });
      expect(await tasks.pass("ai", null)).toEqual([]);
      expect(await theRow()).toMatchObject({ stage: "backlog", needsAttention: true });
    });
  });

  describe("a flag of the removed plan approval (AI-899)", () => {
    const planFlag = (cause: "plan_review" | "plan_rejected") =>
      tracker.updateTicket(
        "ai",
        ticket.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: { kind: "system", cause, note: "A plan waits.", at: FAILED_AT },
          },
        },
        "system",
      );
    const lastComment = async () =>
      (await tracker.listEvents("ai", ticket.id)).filter((e) => e.kind === "comment").at(-1)?.body;

    it.each(["plan_review", "plan_rejected"] as const)(
      "GivenA%sFlagInProgressAndReady_WhenPassed_ThenItClearsAndGoesBackToReadyForAutoBuild",
      async (cause) => {
        await tracker.updateTicket("ai", ticket.id, { fields: { dorStatus: "met" } }, "system");
        await planFlag(cause);
        await tasks.pass("ai", null);
        expect(await current()).toMatchObject({
          needsAttention: false,
          stage: "ready",
          // Not Andy's start: auto-build takes it under its caps.
          queuedStep: null,
        });
        expect(await lastComment()).toBe(LEGACY_PLAN_TEXT.ready);
        expect((await autopilot.view("ai")).actions).toEqual([]);
      },
    );

    it("GivenAPlanFlagInBacklog_WhenPassed_ThenItIsOnlyCleared", async () => {
      await tracker.updateTicket(
        "ai",
        ticket.id,
        { stage: { to: "backlog", forced: true, reason: null } },
        OWNER,
      );
      await planFlag("plan_review");
      await tasks.pass("ai", null);
      expect(await current()).toMatchObject({ needsAttention: false, stage: "backlog" });
      expect(await lastComment()).toBe(LEGACY_PLAN_TEXT.cleared);
    });
  });

  describe("a flag with no reason", () => {
    /** The pre-AI-719 dispatch write: the reason dropped, the flag left up (MEDI-15). */
    async function dropReason(): Promise<void> {
      const t = await current();
      vi.spyOn(tracker, "listTickets").mockResolvedValueOnce([{ ...t, needsYouReason: null }]);
    }

    it("GivenTheSystemsFlagLostItsReason_WhenPassed_ThenItIsClearedWithAComment", async () => {
      await dropReason();
      await tasks.pass("ai", null);
      expect(await current()).toMatchObject({ needsAttention: false, needsYouReason: null });
      const comments = (await tracker.listEvents("ai", ticket.id)).filter(
        (e) => e.kind === "comment",
      );
      expect(comments.at(-1)?.body).toBe(REASONLESS_CLEARED.idle);
    });

    it("GivenOpenQuestions_WhenPassed_ThenTheyBecomeTheReason", async () => {
      await tracker.askQuestion("ai", ticket.id, { text: "Which?" }, "system");
      await dropReason();
      await tasks.pass("ai", null);
      expect(await current()).toMatchObject({
        needsAttention: true,
        needsYouReason: { kind: "system", cause: "questions" },
      });
    });

    it("GivenAPersonFlaggedIt_WhenPassed_ThenItStays", async () => {
      await tracker.updateTicket("ai", ticket.id, { fields: { needsAttention: false } }, "system");
      await tracker.updateTicket("ai", ticket.id, { fields: { needsAttention: true } }, OWNER);
      await tasks.pass("ai", null);
      expect(await current()).toMatchObject({ needsAttention: true, needsYouReason: null });
    });
  });
});
