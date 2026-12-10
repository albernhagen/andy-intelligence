import {
  DEFAULT_ROUTING,
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  RoutingConfig,
  TASK_EVAL_LIMITS,
  type Run,
  type TaskEvalCase,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import { RunService, STEP_LIMITS } from "./runs";
import { TASK_EVAL_CASES_DIR, TaskEvalService, parseCase, resultOf } from "./task-evals";
import { WorkflowExecutor, buildOutput } from "./test-executor";

const PLATFORM = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const MEDI = {
  ...PLATFORM,
  fullName: "albernhagen/medi",
  url: "https://github.com/albernhagen/medi",
};
const sha = (c: string) => c.repeat(40);
const ANDY = "user:andy" as const;

const buildCase = (id: string, over: Partial<TaskEvalCase> = {}) => ({
  id,
  step: "build",
  project: "AI",
  why: "A small build with tests.",
  baseSha: sha("a"),
  knownGoodSha: sha("b"),
  ticket: {
    key: "AI-424",
    title: "Show cost on tickets",
    body: "Body",
    acceptanceCriteria: ["The ticket page shall show its cost."],
    size: "S",
  },
  hiddenTests: ["packages/domain/src/cost.test.ts"],
  ...over,
});

const fixCase = (id: string) =>
  buildCase(id, {
    step: "fix",
    fix: {
      pullRequest: 12,
      branch: "agent/AI-424/run-1",
      failedChecks: [{ name: "ci", log: "error TS2322 in a.ts" }],
    },
  });

describe("parseCase", () => {
  it("GivenValidCaseText_WhenParsed_ThenTheCaseWithDefaults", () => {
    const out = parseCase("build-ai", JSON.stringify(buildCase("build-ai")));
    expect(out).toMatchObject({ id: "build-ai", case: { fix: null, ticket: { assumptions: [] } } });
  });

  it("GivenBadCaseFiles_WhenParsed_ThenEachSaysWhy", () => {
    expect(parseCase("x", null)).toEqual({ id: "x", problem: "the case file is gone" });
    expect(parseCase("x", "{")).toEqual({ id: "x", problem: "the case file isn't JSON" });
    expect(parseCase("x", JSON.stringify(buildCase("y")))).toEqual({
      id: "x",
      problem: "the case's id isn't its file name",
    });
    expect(parseCase("x", "x".repeat(TASK_EVAL_LIMITS.caseBytes + 1))).toMatchObject({
      problem: expect.stringContaining("bytes"),
    });
    // A fix case must carry its PR; a build case mustn't.
    expect(parseCase("x", JSON.stringify(buildCase("x", { step: "fix" })))).toMatchObject({
      problem: expect.stringContaining("fix"),
    });
    // Hidden test paths stay inside the repo.
    expect(
      parseCase("x", JSON.stringify(buildCase("x", { hiddenTests: ["../etc/passwd"] }))),
    ).toMatchObject({ problem: expect.stringContaining("hiddenTests") });
  });
});

describe("resultOf", () => {
  const waiting = {
    caseId: "c",
    step: "build" as const,
    project: "AI",
    ticketKey: "AI-1",
    state: "running" as const,
    runId: "r1",
    projectId: "ai",
    model: "opus",
    effort: null,
    costUsd: null,
    turns: null,
    capped: null,
    blocked: null,
    failureCause: null,
    reason: null,
  };
  const task = (over: Partial<Run>) =>
    ({
      status: "succeeded",
      failure: null,
      blockers: [],
      costUsd: 0.4,
      usage: { turns: 30 },
      error: null,
      ...over,
    }) as unknown as Run;

  it("GivenAFinishedTask_WhenRecorded_ThenPassedWithItsNumbers", () => {
    expect(resultOf(waiting, task({}))).toMatchObject({
      state: "passed",
      costUsd: 0.4,
      turns: 30,
      capped: false,
      blocked: false,
      reason: null,
    });
  });

  it("GivenACappedOrBlockedTask_WhenRecorded_ThenFailedAndMarked", () => {
    expect(
      resultOf(
        waiting,
        task({
          status: "failed",
          failure: { cause: "turn_limit", evidence: "error_max_turns", platform: false },
          error: "stopped at its turn limit",
        }),
      ),
    ).toMatchObject({ state: "failed", capped: true, failureCause: "turn_limit" });
    expect(
      resultOf(
        waiting,
        task({ blockers: [{ kind: "sandbox", detail: "proxy blocked" }] as never }),
      ),
    ).toMatchObject({ state: "failed", blocked: true, reason: "It reported a blocker." });
  });
});

describe("TaskEvalService", () => {
  let now: Date;
  const clock = () => now;
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let quota: InMemoryQuotaStore;
  let store: InMemoryTaskEvalStore;
  let runs: RunService;
  let evals: TaskEvalService;
  let ai: string;
  let ids = 0;

  const putCase = (c: { id: string }) =>
    host.files.set(`${TASK_EVAL_CASES_DIR}/${c.id}.json`, JSON.stringify(c));
  const task = async (runId: string) => (await runStore.get(runId))!;
  const report = async (run: Run, over: Record<string, unknown> = {}) =>
    runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "Done.",
      tokensIn: 10,
      tokensOut: 5,
      costUsd: null,
      output: buildOutput,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        turns: 12,
        wallMs: 1000,
      },
      ...over,
    } as never);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-10T01:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    runStore = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([PLATFORM, MEDI], clock);
    quota = new InMemoryQuotaStore();
    store = new InMemoryTaskEvalStore();
    runs = new RunService(tracker, runStore, new WorkflowExecutor(host), clock);
    evals = new TaskEvalService(
      store,
      runs,
      tracker,
      host,
      quota,
      PLATFORM.fullName,
      clock,
      () => `e${++ids}`,
      runStore,
    );
    runs.setTaskEvals(evals);
    ai = (await tracker.createProject({ name: "AI", key: "AI", repos: [PLATFORM.fullName] })).id;
    await tracker.updateProject(ai, { buildEnabled: true, runsAtOnce: 2 });
    const medi = await tracker.createProject({ name: "medi", key: "MEDI", repos: [MEDI.fullName] });
    await tracker.updateProject(medi.id, { buildEnabled: true, runsAtOnce: 2 });
  });

  it("GivenTwoCases_WhenStarted_ThenTheFirstRunsAsAnEvalTaskAtItsCommitAndTheSecondWaits", async () => {
    putCase(buildCase("a-build"));
    putCase(
      buildCase("b-medi", {
        project: "MEDI",
        ticket: { ...buildCase("x").ticket, key: "MEDI-12" },
      } as never),
    );

    const run = await evals.start(ANDY, { cases: [] });

    expect(run.cases.map((c) => [c.caseId, c.state])).toEqual([
      ["a-build", "running"],
      ["b-medi", "waiting"],
    ]);
    const t = await task(run.cases[0]!.runId!);
    expect(t).toMatchObject({
      projectId: ai,
      ticketId: null,
      step: "build",
      maxTurns: STEP_LIMITS.build.maxTurns,
      route: { harness: "claude-code", provider: "claude-sub" },
      evalCase: { evalRunId: run.id, caseId: "a-build", baseSha: sha("a"), ticketKey: "AI-424" },
    });
    expect(run.cases[0]!.model).toBe(t.route.model);
    const context = await runs.context(t.id, t.executor!);
    expect(context).toMatchObject({
      step: "build",
      ticket: { projectId: ai, key: "AI-424", title: "Show cost on tickets" },
      branch: `agent/AI-424/${t.id}`,
      sync: null,
      eval: { baseSha: sha("a") },
    });
    expect(context.checks?.length).toBeGreaterThan(0);
    expect(context.prompt).toContain("Show cost on tickets");
  });

  it("GivenARunningEvalTask_WhenItReports_ThenItsNumbersAreKeptAndTheNextCaseStartsInItsOwnProject", async () => {
    putCase(buildCase("a-build"));
    putCase(
      buildCase("b-medi", {
        project: "MEDI",
        ticket: { ...buildCase("x").ticket, key: "MEDI-12" },
      } as never),
    );
    const run = await evals.start(ANDY, { cases: [] });
    const first = await task(run.cases[0]!.runId!);

    expect(await report(first)).toBe("recorded");

    const after = (await store.get(run.id))!;
    expect(after.cases[0]).toMatchObject({
      state: "passed",
      turns: 12,
      capped: false,
      blocked: false,
    });
    expect(after.cases[1]!.state).toBe("running");
    const second = await task(after.cases[1]!.runId!);
    expect(second.executor?.repo).toBe(MEDI.fullName);
    // No PR, no push: the task asks for a push token and is refused.
    await expect(runs.claimPushGrant(second.id, second.executor!)).rejects.toThrow(/never push/);

    await report(second, { status: "failed", summary: "error_max_turns", output: undefined });
    const done = (await store.get(run.id))!;
    expect(done.status).toBe("finished");
    expect(done.endedAt).not.toBeNull();
    expect(done.cases[1]).toMatchObject({
      state: "failed",
      capped: true,
      failureCause: "turn_limit",
    });
  });

  it("GivenAResultWithoutItsStepsShape_WhenReported_ThenTheCaseFails", async () => {
    putCase(buildCase("a-build"));
    const run = await evals.start(ANDY, { cases: [] });
    await report(await task(run.cases[0]!.runId!), { output: { nope: true } });
    expect((await store.get(run.id))!.cases[0]).toMatchObject({
      state: "failed",
      reason: expect.stringContaining("result schema"),
    });
  });

  it("GivenTheQuotaAtItsReserve_WhenTheNextCaseWouldStart_ThenTheRunStopsAndListsTheSkippedCases", async () => {
    putCase(buildCase("a-build"));
    putCase(buildCase("b-build"));
    putCase(buildCase("c-build"));
    const run = await evals.start(ANDY, { cases: [] });
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 85,
        resetsAt: "2026-12-12T00:00:00.000Z",
        source: "claude-code-rate-limit-event",
        takenAt: now.toISOString(),
        confidence: "high",
      },
    ]);

    await report(await task(run.cases[0]!.runId!));

    const stopped = (await store.get(run.id))!;
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toMatch(/80% quota reserve/);
    expect(stopped.cases.map((c) => c.state)).toEqual(["passed", "skipped", "skipped"]);
    expect(stopped.cases[1]!.reason).toMatch(/quota reserve/);
  });

  it("GivenNoQuotaReading_WhenTheNextCaseWouldStart_ThenItStartsAsTheBuildQueueWould", async () => {
    putCase(buildCase("a-build"));
    putCase(buildCase("b-build"));
    const run = await evals.start(ANDY, { cases: [] });

    await report(await task(run.cases[0]!.runId!));

    expect((await store.get(run.id))!.cases.map((c) => c.state)).toEqual(["passed", "running"]);
  });

  it("GivenAFixCase_WhenItStarts_ThenItsContextNamesThePrAndTheRedHead", async () => {
    putCase(fixCase("a-fix"));
    const run = await evals.start(ANDY, { cases: [] });
    const t = await task(run.cases[0]!.runId!);
    const context = await runs.context(t.id, t.executor!);
    expect(context).toMatchObject({
      step: "fix",
      sync: { pullRequest: 12, headSha: sha("a") },
      eval: { baseSha: sha("a") },
      branch: `agent/AI-424/${t.id}`,
    });
    expect(context.prompt).toContain("error TS2322 in a.ts");
  });

  it("GivenACaseThatCantStart_WhenStarted_ThenItFailsWithTheReasonAndTheNextRuns", async () => {
    putCase(buildCase("a-build", { project: "NOPE" }));
    putCase(buildCase("b-build"));
    const run = await evals.start(ANDY, { cases: [] });
    expect(run.cases[0]).toMatchObject({
      state: "failed",
      reason: "Couldn't start: there is no project NOPE",
    });
    expect(run.cases[1]!.state).toBe("running");
  });

  it("GivenARouteThatBillsPerUse_WhenACaseStarts_ThenItIsRefused", async () => {
    const paid = RoutingConfig.parse({
      ...DEFAULT_ROUTING,
      providers: {
        ...DEFAULT_ROUTING.providers,
        "claude-api": {
          enabled: true,
          reservePct: 0,
          warnPct: 70,
          pausePct: 80,
          dailyTaskLimit: null,
        },
      },
      tiers: Object.fromEntries(
        Object.keys(DEFAULT_ROUTING.tiers).map((k) => [
          k,
          [{ harness: "claude-code", provider: "claude-api", model: "opus" }],
        ]),
      ),
    });
    const routed = new RunService(
      tracker,
      runStore,
      new WorkflowExecutor(host),
      clock,
      null,
      null,
      null,
      null,
      null,
      null,
      { getGlobal: async () => paid, getProject: async () => null },
    );
    const project = (await tracker.getProject(ai))!;
    const c = parseCase("a", JSON.stringify(buildCase("a")));
    if (!("case" in c)) throw new Error("bad case");
    await expect(routed.startEvalCase("e1", c.case, project)).rejects.toThrow(
      /bills per use|no usable route/,
    );
    expect(await runStore.listActive(ai)).toEqual([]);
  });

  it("GivenARunInFlightOrBadRequests_WhenStarted_ThenRefused", async () => {
    await expect(evals.start(ANDY, { cases: [] })).rejects.toThrow(/no usable eval case/);
    putCase(buildCase("a-build"));
    await expect(evals.start(ANDY, { cases: ["zzz"] })).rejects.toThrow(/no eval case named zzz/);
    await expect(evals.start("agent:r1", { cases: [] })).rejects.toBeInstanceOf(DomainError);
    await evals.start(ANDY, { cases: [] });
    await expect(evals.start(ANDY, { cases: [] })).rejects.toThrow(/already in flight/);
    expect(await evals.list(ANDY)).toHaveLength(1);
  });

  it("GivenACaseWhoseEndWasNeverRecorded_WhenTheNextRunStarts_ThenTheOldRunIsSettledFirst", async () => {
    putCase(buildCase("a-build"));
    const stuck = await evals.start(ANDY, { cases: [] });
    runs.setTaskEvals(null); // the end is lost: nothing tells the eval run
    expect(await report(await task(stuck.cases[0]!.runId!))).toBe("recorded");
    runs.setTaskEvals(evals);
    expect((await store.get(stuck.id))!.status).toBe("running");

    now = new Date(now.getTime() + 60_000);
    const next = await evals.start(ANDY, { cases: [] });

    expect((await store.get(stuck.id))!).toMatchObject({
      status: "finished",
      cases: [{ state: "passed", turns: 12 }],
    });
    expect(next.status).toBe("running");
  });

  it("GivenTwoStartsAtOnce_WhenBothPassTheInFlightCheck_ThenTheLaterOneStopsBeforeACase", async () => {
    putCase(buildCase("a-build"));
    const first = await evals.start(ANDY, { cases: [] });
    now = new Date(now.getTime() + 1000);
    // The second start read the runs before the first one was written.
    vi.spyOn(store, "listRecent").mockResolvedValueOnce([]).mockResolvedValueOnce([]);

    const second = await evals.start(ANDY, { cases: [] });

    expect(second).toMatchObject({
      status: "stopped",
      cases: [{ state: "skipped", runId: null }],
    });
    expect(second.stopReason).toMatch(/started at the same time/);
    expect((await store.get(first.id))!.status).toBe("running");
    expect((await runStore.listActive(ai)).filter((r) => r.evalCase)).toHaveLength(1);
  });

  it("GivenMoreCasesThanTheCap_WhenStarted_ThenOnlyTheFirstFiveByIdRun", async () => {
    for (const id of ["f", "e", "d", "c", "b", "a"]) putCase(buildCase(id));
    const run = await evals.start(ANDY, { cases: [] });
    expect(run.cases.map((c) => c.caseId)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("GivenAnEvalTaskPastItsDeadline_WhenTheWatchdogEndsIt_ThenTheCaseFailsWithoutARetry", async () => {
    putCase(buildCase("a-build"));
    const run = await evals.start(ANDY, { cases: [] });
    const t = await task(run.cases[0]!.runId!);
    now = new Date(now.getTime() + (STEP_LIMITS.build.timeoutMinutes + 1) * 60_000);
    await runs.checkDeadline(t.id);
    const after = (await store.get(run.id))!;
    expect(after.status).toBe("finished");
    expect(after.cases[0]!.state).toBe("failed");
    expect(await runStore.listActive(ai)).toEqual([]);
  });
});
