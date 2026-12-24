import { InMemoryAutopilotLog, InMemoryWorkTracker, type Run, type Ticket } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOPILOT_LIMITS } from "./autopilot";
import { AutopilotEvalFix, EVAL_FIX_REASON, evalFixChoice } from "./autopilot-eval-fix";
import { failedTaskChoice } from "./autopilot-task-choice";
import { whyContext, whyYouReason } from "./autopilot-why";

const NOW = new Date("2026-12-24T12:00:00.000Z");

const evalRegressedReason = {
  kind: "system" as const,
  cause: "eval_regressed" as const,
  note: "Needs you: the weekly eval run w2 scored worse than w1.",
  at: NOW.toISOString(),
};

describe("AutopilotEvalFix (AI-1181)", () => {
  let tracker: InMemoryWorkTracker;
  let log: InMemoryAutopilotLog;
  let projectId: string;
  let ticket: Ticket;

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker(() => NOW);
    log = new InMemoryAutopilotLog();
    projectId = (await tracker.createProject({ name: "AI", key: "AI", repos: ["acme/ai"] })).id;
    await tracker.updateProject(projectId, { autopilot: true });
    const t = await tracker.createTicket(
      projectId,
      { title: "Fix eval regression: weekly run w2" },
      "system",
    );
    ticket = await tracker.updateTicket(
      projectId,
      t.id,
      {
        stage: { to: "ready", forced: false, reason: null },
        fields: { needsAttention: true, needsYouReason: evalRegressedReason },
      },
      "system",
    );
  });

  function autopilot(active: Run[] = [{ id: "r2" } as Run]) {
    const runs = {
      start: vi.fn(async () => {
        // The start clears the flag, as `markInProgress` does.
        await tracker.updateTicket(
          projectId,
          ticket.id,
          {
            stage: { to: "in_progress", forced: true, reason: null },
            fields: { needsAttention: false, needsYouReason: null },
          },
          "system",
        );
        return { id: "r2" } as Run;
      }),
      activeForTicket: vi.fn(async () => active),
      cancelForTicket: vi.fn(async () => undefined),
    };
    return { runs, a: new AutopilotEvalFix(tracker, log, runs as never, () => NOW) };
  }

  const reflag = () =>
    tracker.updateTicket(
      projectId,
      ticket.id,
      {
        stage: { to: "ready", forced: false, reason: null },
        fields: { needsAttention: true, needsYouReason: evalRegressedReason },
      },
      "system",
    );

  it("GivenAnEvalRegressedFlagInReady_WhenAPassRuns_ThenAutopilotStartsItsFixBuildAndLogsIt", async () => {
    const { a, runs } = autopilot();
    const [first] = await a.pass(projectId, 5);
    expect(first).toMatchObject({
      kind: "eval_fix_build",
      reason: EVAL_FIX_REASON,
      runId: "r2",
      subject: { type: "ticket", id: ticket.id },
    });
    expect(runs.start).toHaveBeenCalledWith(projectId, ticket.id, "build");
    const comments = (await tracker.listEvents(projectId, ticket.id)).filter(
      (e) => e.kind === "comment" && e.actor === "autopilot",
    );
    expect(comments).toHaveLength(1);
  });

  it("GivenTheFlagRaisedBeforeTheMoveToReady_WhenAPassRuns_ThenNothingStarts", async () => {
    await tracker.updateTicket(
      projectId,
      ticket.id,
      { stage: { to: "backlog", forced: true, reason: null } },
      "system",
    );
    const { a, runs } = autopilot();
    expect(await a.pass(projectId, 5)).toEqual([]);
    expect(runs.start).not.toHaveBeenCalled();
  });

  it("GivenItsFixBuildFailedOnce_WhenFlaggedAgain_ThenNoSecondBuildStartsAndItWaitsForAndy", async () => {
    const { a, runs } = autopilot();
    await a.pass(projectId, 5);
    await reflag();
    expect(await a.pass(projectId, 5)).toEqual([]);
    expect(runs.start).toHaveBeenCalledTimes(1);
    expect((await log.get(projectId))?.actions).toHaveLength(1);
    const item = {
      type: "ticket" as const,
      ticket: (await tracker.getTicket(projectId, ticket.id))!,
      openQuestions: 0,
    };
    expect(whyYouReason(item, whyContext(true, await log.get(projectId), NOW))).toBe(
      "eval_fix_once",
    );
  });

  it("GivenTheFixBuildCantStart_WhenAPassRuns_ThenItIsLoggedOnceAndNotTriedAgain", async () => {
    const { a, runs } = autopilot();
    runs.start.mockRejectedValueOnce(new Error("run_limit"));
    const [first] = await a.pass(projectId, 5);
    expect(first?.reason).toContain("couldn't start");
    expect(await a.pass(projectId, 5)).toEqual([]);
    expect(runs.start).toHaveBeenCalledTimes(1);
  });

  it("GivenTheDailyCapUsed_WhenAPassRuns_ThenTheFlagStaysWithItsButton", async () => {
    const used = Array.from({ length: AUTOPILOT_LIMITS.perDay }, (_, i) => ({
      id: `x${i}`,
      projectId,
      kind: "restart_task" as const,
      subject: { type: "ticket" as const, id: `other${i}`, title: `AI-${i}: other` },
      reason: "earlier",
      at: NOW.toISOString(),
      pullRequest: null,
      undoneAt: null,
      undoneBy: null,
    }));
    await log.update(projectId, () => ({ state: { actions: used }, result: null }));
    const { a, runs } = autopilot();
    expect(await a.pass(projectId, 5)).toEqual([]);
    expect(runs.start).not.toHaveBeenCalled();
    const now = await tracker.getTicket(projectId, ticket.id);
    expect(now).toMatchObject({
      needsAttention: true,
      needsYouReason: { cause: "eval_regressed" },
    });
  });

  it("GivenAFixBuild_WhenUndone_ThenItStopsAndTheFlagComesBack", async () => {
    const { a, runs } = autopilot();
    const [action] = await a.pass(projectId, 5);
    await a.putBack(projectId, action!, "andy");
    expect(runs.cancelForTicket).toHaveBeenCalledWith(projectId, ticket.id);
    const now = await tracker.getTicket(projectId, ticket.id);
    expect(now?.needsAttention).toBe(true);
    expect(now?.needsYouReason).toMatchObject({ cause: "eval_regressed" });
  });

  it("GivenTheFixBuildEnded_WhenUndone_ThenUndoIsRefused", async () => {
    const { a } = autopilot([]);
    const [action] = await a.pass(projectId, 5);
    await expect(a.putBack(projectId, action!, "andy")).rejects.toThrow(/already ended/);
  });

  it("GivenTheRule_WhenChosen_ThenItAsksWhenOffUndoneSpentOrCapped", () => {
    const ctx = {
      enabled: true,
      undone: new Set<string>(),
      lastDay: 0,
      evalFixed: new Set<string>(),
    };
    expect(evalFixChoice(ticket, ctx)).toMatchObject({ act: true, kind: "eval_fix_build" });
    expect(evalFixChoice(ticket, { ...ctx, enabled: false })).toEqual({ act: false, why: "off" });
    expect(evalFixChoice(ticket, { ...ctx, undone: new Set([ticket.id]) })).toEqual({
      act: false,
      why: "undone",
    });
    expect(evalFixChoice(ticket, { ...ctx, evalFixed: new Set([ticket.id]) })).toEqual({
      act: false,
      why: "eval_fix_once",
    });
    expect(evalFixChoice(ticket, { ...ctx, lastDay: AUTOPILOT_LIMITS.perDay })).toEqual({
      act: false,
      why: "daily_cap",
    });
    expect(evalFixChoice({ ...ticket, needsAttention: false }, ctx)).toBeNull();
    expect(
      evalFixChoice(
        { ...ticket, needsYouReason: { ...evalRegressedReason, cause: "deploy_failed" } },
        ctx,
      ),
    ).toBeNull();
  });

  it("GivenAutopilotOn_WhenWhyYouIsShown_ThenItSaysNextPass", () => {
    const item = { type: "ticket" as const, ticket, openQuestions: 0 };
    expect(whyYouReason(item, whyContext(true, { actions: [] }, NOW))).toBe("next_pass");
  });

  it("GivenItsAutomaticFixBuildFailed_WhenAChangeLands_ThenTheTaskRestartRuleLeavesItToAndy", async () => {
    const { a } = autopilot();
    await a.pass(projectId, 5);
    const failedBuild = {
      ...ticket,
      stage: "in_progress" as const,
      needsAttention: true,
      needsYouReason: {
        kind: "task_failed" as const,
        step: "build" as const,
        runId: "r2",
        reason: "Checks failed.",
        logUrl: null,
        at: new Date(NOW.getTime() - 60_000).toISOString(),
        failure: { cause: "checks_failed" as const, evidence: "pnpm test failed", platform: false },
      },
    } as Ticket;
    const ctx = {
      enabled: true,
      undone: new Set<string>(),
      lastDay: 0,
      restartedToday: new Set<string>(),
      sentBack: new Set<string>(),
      change: { kind: "main_commit" as const, at: NOW },
      autoRefine: true,
    };
    expect(failedTaskChoice(failedBuild, null, ctx)).toMatchObject({
      act: true,
      kind: "restart_task",
    });
    expect(
      failedTaskChoice(failedBuild, null, { ...ctx, evalFixed: new Set([ticket.id]) }),
    ).toEqual({ act: false, why: "eval_fix_once" });
    const item = { type: "ticket" as const, ticket: failedBuild, openQuestions: 0 };
    expect(whyYouReason(item, whyContext(true, await log.get(projectId), NOW))).toBe(
      "eval_fix_once",
    );
  });

  it("GivenItsAutomaticFixBuildStoppedAtTheUsageLimit_WhenTheQuotaResets_ThenTheRestartRuleStillRestartsIt", async () => {
    const { a } = autopilot();
    await a.pass(projectId, 5);
    const failedAt = new Date(NOW.getTime() - 60_000).toISOString();
    const quotaStopped = {
      ...ticket,
      stage: "in_progress" as const,
      needsAttention: true,
      needsYouReason: {
        kind: "task_failed" as const,
        step: "build" as const,
        runId: "r2",
        reason: "Usage limit reached.",
        logUrl: null,
        at: failedAt,
        failure: { cause: "quota" as const, evidence: "usage limit", platform: false },
      },
    } as Ticket;
    const ctx = {
      enabled: true,
      undone: new Set<string>(),
      lastDay: 0,
      restartedToday: new Set<string>(),
      sentBack: new Set<string>(),
      change: null,
      autoRefine: true,
      evalFixed: new Set([ticket.id]),
      quotaReset: () => true,
    };
    expect(failedTaskChoice(quotaStopped, null, ctx)).toMatchObject({
      act: true,
      kind: "restart_task",
    });
    expect(
      failedTaskChoice(quotaStopped, null, { ...ctx, restartedToday: new Set([ticket.id]) }),
    ).toEqual({ act: false, why: "restarted_once" });
    const item = { type: "ticket" as const, ticket: quotaStopped, openQuestions: 0 };
    expect(whyYouReason(item, whyContext(true, await log.get(projectId), NOW))).toBe(
      "waits_for_quota",
    );
  });
});
