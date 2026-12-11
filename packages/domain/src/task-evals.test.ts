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
import {
  TASK_EVAL_CASES_DIR,
  TaskEvalService,
  aliasEvalView,
  parseCase,
  resultOf,
  routeKeyOf,
  verdictOf,
} from "./task-evals";
import { refineReadyProblem } from "./task-eval-runs";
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
const GOOD_GRADE = {
  checks: { passed: true, failedCheck: null, problem: null },
  criteria: [{ met: true, why: "The diff adds the cost line." }],
  problem: null,
};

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
    failedCheck: null,
    criteriaMet: null,
    criteriaTotal: null,
  };
  const task = (over: Partial<Run>) =>
    ({
      step: "build",
      status: "succeeded",
      failure: null,
      blockers: [],
      costUsd: 0.4,
      usage: { turns: 30 },
      error: null,
      evalCase: { criteria: ["The page shall show its cost."], judgeModel: "haiku" },
      evalGrade: GOOD_GRADE,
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

  it("GivenAFailedCheckOrUnmetCriterion_WhenGraded_ThenFailedNamingWhich", () => {
    expect(
      resultOf(
        waiting,
        task({
          evalGrade: {
            ...GOOD_GRADE,
            checks: { passed: false, failedCheck: "pnpm run --if-present test", problem: null },
          },
        }),
      ),
    ).toMatchObject({
      state: "failed",
      failedCheck: "pnpm run --if-present test",
      criteriaMet: 1,
      reason: expect.stringContaining("pnpm run --if-present test"),
    });
    expect(
      resultOf(
        waiting,
        task({ evalGrade: { ...GOOD_GRADE, criteria: [{ met: false, why: "No cost line." }] } }),
      ),
    ).toMatchObject({
      state: "failed",
      criteriaMet: 0,
      criteriaTotal: 1,
      reason: expect.stringContaining("No cost line."),
    });
  });

  it("GivenAGraderThatDidntRun_WhenGraded_ThenFailedWithWhy", () => {
    expect(resultOf(waiting, task({ evalGrade: null }))).toMatchObject({
      state: "failed",
      reason: expect.stringContaining("The checks didn't run"),
    });
    expect(
      resultOf(
        waiting,
        task({ evalCase: { criteria: ["The page shall show it."], judgeModel: null } as never }),
      ),
    ).toMatchObject({ state: "failed", reason: expect.stringContaining("No judge") });
    // A refine is judged only; a fix is checked only.
    expect(
      resultOf(
        { ...waiting, step: "refine" },
        task({
          step: "refine",
          evalGrade: { checks: null, criteria: GOOD_GRADE.criteria, problem: null },
        }),
      ).state,
    ).toBe("passed");
    expect(
      resultOf(
        { ...waiting, step: "fix" },
        task({
          step: "fix",
          evalCase: { criteria: [], judgeModel: null } as never,
          evalGrade: { ...GOOD_GRADE, criteria: null },
        }),
      ).state,
    ).toBe("passed");
  });
});

describe("refineReadyProblem", () => {
  const refined = {
    summary: "Ready.",
    type: "feature",
    size: "S",
    sizeReason: "One screen.",
    risk: "low",
    riskReason: "r",
    confidence: "high",
    confidenceReason: "r",
    outOfScope: [],
    touches: [],
    body: null,
    acceptanceCriteria: ["WHEN asked, the system shall show the cost."],
    outcome: "ready",
    reason: null,
    children: [],
    gaps: [],
  };
  it("GivenARefinedTicket_WhenChecked_ThenReadyOnlyWhenItMeetsTheChecklist", () => {
    expect(refineReadyProblem(refined)).toBeNull();
    expect(
      refineReadyProblem({ ...refined, outcome: "send_back", reason: "Needs a design first." }),
    ).toMatch(/outcome: send_back/);
    expect(refineReadyProblem({ ...refined, acceptanceCriteria: ["Shows the cost."] })).toMatch(
      /EARS/,
    );
  });
});

describe("verdictOf", () => {
  const done = (state: "passed" | "failed", costUsd: number) =>
    ({ caseId: `c-${costUsd}`, state, costUsd, model: "opus", effort: null }) as never;
  const baselineRun = (passRate: number, costPerCompletedUsd: number | null) =>
    ({
      id: "base",
      verdict: { passRate, costPerCompletedUsd },
    }) as never;

  it("GivenNoBaseline_WhenJudged_ThenItsNumbersAndNoBaseline", () => {
    expect(verdictOf([done("passed", 1), done("failed", 1)], null)).toEqual({
      state: "no_baseline",
      passRate: 50,
      costPerCompletedUsd: 2,
      baselineRunId: null,
      baselinePassRate: null,
      baselineCostPerCompletedUsd: null,
      reasons: [],
    });
  });

  it("GivenABaseline_WhenThePassRateDropsOrCostRisesPastTheThresholds_ThenFailed", () => {
    const four = [done("passed", 1), done("passed", 1), done("passed", 1), done("failed", 1)];
    expect(verdictOf(four, baselineRun(80, 1.3)).state).toBe("passed"); // 5 points, +2.6%
    expect(verdictOf(four, baselineRun(90, 1.3))).toMatchObject({
      state: "failed",
      reasons: [expect.stringContaining("15 points")],
    });
    expect(verdictOf(four, baselineRun(75, 1))).toMatchObject({
      state: "failed",
      baselineRunId: "base",
      reasons: [expect.stringContaining("33%")],
    });
  });

  it("GivenCases_WhenKeyed_ThenByCaseModelAndEffort", () => {
    expect(
      routeKeyOf([
        { caseId: "b", model: "opus", effort: "high" },
        { caseId: "a", model: "sonnet", effort: null },
      ] as never),
    ).toBe("a=sonnet/-,b=opus/high");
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
      evalGrade: GOOD_GRADE,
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
      eval: {
        baseSha: sha("a"),
        knownGoodSha: sha("b"),
        hiddenTests: ["packages/domain/src/cost.test.ts"],
        criteria: ["The ticket page shall show its cost."],
        judgeModel: expect.any(String),
      },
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

  it("GivenACheapModelIdTheExecutorWouldRefuse_WhenACaseStarts_ThenItHasNoJudge", async () => {
    const odd = RoutingConfig.parse({
      ...DEFAULT_ROUTING,
      tiers: {
        ...DEFAULT_ROUTING.tiers,
        cheap: [{ harness: "claude-code", provider: "claude-sub", model: "Claude/Haiku:1" }],
      },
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
      { getGlobal: async () => odd, getProject: async () => null },
    );
    const project = (await tracker.getProject(ai))!;
    const c = parseCase("a", JSON.stringify(buildCase("a")));
    if (!("case" in c)) throw new Error("bad case");
    const run = await routed.startEvalCase("e1", c.case, project);
    expect(run.evalCase?.judgeModel).toBeNull();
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

  it("GivenTwoFinishedRunsOnTheSameRoutes_WhenTheSecondEnds_ThenItIsJudgedAgainstTheFirst", async () => {
    putCase(buildCase("a-build"));
    const first = await evals.start(ANDY, { cases: [] });
    await report(await task(first.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(first.id))!).toMatchObject({
      status: "finished",
      routeKey: expect.stringMatching(/^a-build=/),
      verdict: { state: "no_baseline", passRate: 100 },
    });

    now = new Date(now.getTime() + 60_000);
    const second = await evals.start(ANDY, { cases: [] });
    await report(await task(second.cases[0]!.runId!), {
      evalGrade: { ...GOOD_GRADE, criteria: [{ met: false, why: "No cost line." }] },
    });

    expect((await store.get(second.id))!.verdict).toMatchObject({
      state: "failed",
      passRate: 0,
      baselineRunId: first.id,
      baselinePassRate: 100,
    });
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

  describe("startOnAliasMoves (AI-703)", () => {
    const MOVE = { alias: "sonnet", from: "claude-sonnet-5-0", to: "claude-sonnet-5-5" };

    it("GivenNoMove_WhenCalled_ThenNothingStarts", async () => {
      putCase(buildCase("a-build"));
      expect(await evals.startOnAliasMoves([])).toBeNull();
      expect(await store.listRecent(5)).toEqual([]);
    });

    it("GivenAMove_WhenCalled_ThenOneRunOfEveryCaseStartsByTheSystemNamingTheAliasAndBothVersions", async () => {
      putCase(buildCase("a-build"));
      putCase(buildCase("b-build"));

      const note = await evals.startOnAliasMoves([MOVE, { ...MOVE, alias: "haiku" }]);

      const listed = await store.listRecent(5);
      expect(listed).toHaveLength(1);
      expect(note).toEqual({ runId: listed[0]!.id, note: null });
      expect(listed[0]).toMatchObject({
        startedBy: "system",
        trigger:
          "Model alias moved: sonnet claude-sonnet-5-0 → claude-sonnet-5-5; haiku claude-sonnet-5-0 → claude-sonnet-5-5",
      });
      expect(listed[0]!.cases).toHaveLength(2);
    });

    it("GivenARunInFlightOrNoUsableCase_WhenCalled_ThenNoRunAndTheNoteSaysWhy", async () => {
      expect(await evals.startOnAliasMoves([MOVE])).toEqual({
        runId: null,
        note: expect.stringMatching(/^No eval run started: no usable eval case/),
      });
      putCase(buildCase("a-build"));
      await evals.start(ANDY, { cases: [] });
      expect(await evals.startOnAliasMoves([MOVE])).toEqual({
        runId: null,
        note: "No eval run started: an eval run is already in flight: wait for it to end",
      });
    });

    it("GivenTheQuotaAtItsReserve_WhenCalled_ThenTheRunStopsAndTheNoteSaysWhy", async () => {
      putCase(buildCase("a-build"));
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
      const note = await evals.startOnAliasMoves([MOVE]);
      expect(note?.runId).toEqual(expect.any(String));
      expect(note?.note).toMatch(/80% quota reserve/);
    });
  });
});

describe("aliasEvalView (AI-703)", () => {
  const run = (over: Record<string, unknown>) =>
    ({
      id: "r1",
      status: "finished",
      cases: [{ state: "passed" }, { state: "failed" }],
      stopReason: null,
      verdict: null,
      ...over,
    }) as never;
  const verdict = (over: Record<string, unknown> = {}) => ({
    state: "passed",
    passRate: 80,
    costPerCompletedUsd: 1.5,
    baselineRunId: "r0",
    baselinePassRate: 100,
    baselineCostPerCompletedUsd: 1.25,
    reasons: [],
    ...over,
  });

  it("GivenNoNote_ThenNull", () => {
    expect(aliasEvalView(null, null)).toBeNull();
  });

  it("GivenNoRunStarted_ThenTheNoteSaysWhy", () => {
    expect(aliasEvalView({ runId: null, note: "No eval run started: x" }, null)).toMatchObject({
      state: "not_started",
      line: "No eval run started: x",
    });
  });

  it("GivenTheRunGoneOrRunningOrStopped_ThenItsLine", () => {
    const note = { runId: "r1", note: null };
    expect(aliasEvalView(note, null)?.state).toBe("gone");
    expect(
      aliasEvalView(
        note,
        run({ status: "running", cases: [{ state: "passed" }, { state: "running" }] }),
      )?.line,
    ).toBe("Eval run in progress: 1 of 2 cases done.");
    expect(
      aliasEvalView(note, run({ status: "stopped", stopReason: "the 80% quota reserve" }))?.line,
    ).toBe("The eval run stopped: the 80% quota reserve");
  });

  it("GivenAFinishedRunWithAnEarlierRun_ThenBothSideBySide", () => {
    expect(aliasEvalView({ runId: "r1", note: null }, run({ verdict: verdict() }))).toEqual({
      state: "finished",
      runId: "r1",
      line: "New version: 80% passed, ~$1.50 per passed case. Before the move: 100% passed, ~$1.25 per passed case.",
      passRate: 80,
      costPerPassedUsd: 1.5,
      before: { runId: "r0", passRate: 100, costPerPassedUsd: 1.25 },
    });
  });

  it("GivenAFinishedRunWithNoEarlierRun_ThenItSaysThereWasNone", () => {
    const view = aliasEvalView(
      { runId: "r1", note: null },
      run({
        verdict: verdict({
          state: "no_baseline",
          passRate: 0,
          costPerCompletedUsd: null,
          baselineRunId: null,
          baselinePassRate: null,
          baselineCostPerCompletedUsd: null,
        }),
      }),
    );
    expect(view?.line).toBe(
      "New version: 0% passed, no case passed. No earlier eval run on these models to compare with.",
    );
    expect(view?.before).toBeNull();
  });
});
