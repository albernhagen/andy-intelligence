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
  type TaskEvalCaseResult,
  type TaskEvalRun,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import { RunService, STEP_LIMITS } from "./runs";
import { TASK_EVAL_CASES_DIR, parseCase } from "./task-eval-case-files";
import { TaskEvalService, mainBaselineOf, resultOf, routeKeyOf, verdictOf } from "./task-evals";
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
    modelVersion: null,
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
    configuration: null,
    seconds: null,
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

  it("GivenACappedOrBlockedTask_WhenRecorded_ThenCappedFailsAndABlockerIsMarked", () => {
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
    // AI-1154: a blocker alone doesn't fail a case the graders passed; it is recorded.
    const blockers = [{ kind: "sandbox", detail: "proxy blocked" }] as never;
    expect(resultOf(waiting, task({ blockers }))).toMatchObject({
      state: "passed",
      blocked: true,
      reason: null,
    });
    expect(
      resultOf(
        waiting,
        task({
          blockers,
          evalGrade: { ...GOOD_GRADE, criteria: [{ met: false, why: "No cost line." }] },
        }),
      ),
    ).toMatchObject({
      state: "failed",
      blocked: true,
      reason: expect.stringContaining("It reported a blocker: proxy blocked"),
    });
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
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "low",
    architectureImpactReason: "inside one component",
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
      /the system shall/,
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

describe("mainBaselineOf (AI-882)", () => {
  const run = (id: string, over: Partial<TaskEvalRun> = {}): TaskEvalRun =>
    ({
      id,
      status: "finished",
      routeKey: "a=opus/-",
      pullRequest: null,
      mergedAt: null,
      testsChange: true,
      configurations: [],
      createdAt: "2026-12-10T01:00:00.000Z",
      endedAt: "2026-12-10T02:00:00.000Z",
      ...over,
    }) as TaskEvalRun;

  it("GivenMainAndPrRuns_WhenAMainOrBranchRunFinishes_ThenTheNewestMainRunOnItsRoutesIsItsBaseline", () => {
    const recent = [
      run("pr-open", { pullRequest: 7, endedAt: "2026-12-10T05:00:00.000Z" }),
      run("other-routes", { routeKey: "a=sonnet/-", endedAt: "2026-12-10T04:00:00.000Z" }),
      run("main-running", { status: "running", endedAt: null }),
      run("main-new", { endedAt: "2026-12-10T03:00:00.000Z" }),
      run("main-old"),
    ];
    // A branch run and a main run both compare with main: never an unmerged PR run.
    expect(mainBaselineOf("branch", "a=opus/-", recent)?.id).toBe("main-new");
    expect(mainBaselineOf("main-now", "a=opus/-", recent)?.id).toBe("main-new");
    // Never itself.
    expect(mainBaselineOf("main-new", "a=opus/-", recent)?.id).toBe("main-old");
  });

  it("GivenABranchProceduresRun_WhenJudged_ThenItIsNeverMainsBaseline", () => {
    const recent = [
      run("branch-run", { branch: "AI-883/try", endedAt: "2026-12-10T05:00:00.000Z" }),
      run("main-old"),
    ];
    expect(mainBaselineOf("next", "a=opus/-", recent)?.id).toBe("main-old");
  });

  it("GivenNoMainRunOnTheSameRoutes_WhenJudged_ThenNoBaseline", () => {
    const recent = [run("pr-open", { pullRequest: 7 }), run("other", { routeKey: "b=opus/-" })];
    expect(mainBaselineOf("branch", "a=opus/-", recent)).toBeNull();
    expect(verdictOf([], mainBaselineOf("branch", "a=opus/-", recent)).state).toBe("no_baseline");
  });

  it("GivenAPrRunMergedAfterTheLastMainRun_WhenJudged_ThenItIsMainsBaseline", () => {
    const recent = [
      run("main-new", { endedAt: "2026-12-10T03:00:00.000Z" }),
      run("pr-merged", {
        pullRequest: 7,
        mergedAt: "2026-12-10T04:00:00.000Z",
        verdict: { state: "passed" } as TaskEvalRun["verdict"],
      }),
    ];
    expect(mainBaselineOf("next", "a=opus/-", recent)?.id).toBe("pr-merged");
    // A PR run marked merged while it ran, then failed: never main's.
    const failed = run("pr-failed", {
      pullRequest: 8,
      mergedAt: "2026-12-10T05:00:00.000Z",
      verdict: { state: "failed" } as TaskEvalRun["verdict"],
    });
    expect(mainBaselineOf("next", "a=opus/-", [...recent, failed])?.id).toBe("pr-merged");
  });

  it("GivenAMergedPrRunWithNoBaseline_WhenJudged_ThenItSeedsMainsBaseline (AI-1142)", () => {
    const seed = run("pr-first", {
      pullRequest: 7,
      mergedAt: "2026-12-10T04:00:00.000Z",
      verdict: { state: "no_baseline" } as TaskEvalRun["verdict"],
      cases: [{ state: "failed" }, { state: "passed" }] as TaskEvalRun["cases"],
    });
    expect(mainBaselineOf("next", "a=opus/-", [seed])?.id).toBe("pr-first");
    const zero = run("pr-zero", { ...seed, id: "pr-zero", cases: seed.cases.slice(0, 1) });
    const open = run("pr-open", { ...seed, id: "pr-open", mergedAt: null });
    const mainHarness = run("pr-main", { ...seed, id: "pr-main", testsChange: false });
    expect(mainBaselineOf("next", "a=opus/-", [zero, open, mainHarness])).toBeNull();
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

  it("GivenTwoCases_WhenStarted_ThenBothRunAtOnceAsEvalTasksAtTheirCommits (AI-1154)", async () => {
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
      ["b-medi", "running"],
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
        judgeModel: expect.stringMatching(/^claude-haiku-/),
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

  it("GivenADialOfOne_WhenTwoCasesStart_ThenTheSecondWaitsAndStartsWhenTheFirstEnds (AI-1154)", async () => {
    await tracker.updateProject(ai, { runsAtOnce: 1 });
    putCase(buildCase("a-build"));
    putCase(buildCase("b-build"));

    const run = await evals.start(ANDY, { cases: [] });
    expect(run.cases.map((c) => c.state)).toEqual(["running", "waiting"]);

    await report(await task(run.cases[0]!.runId!));
    expect((await store.get(run.id))!.cases.map((c) => c.state)).toEqual(["passed", "running"]);
  });

  it("GivenTwoCasesEndingAtOnce_WhenACaseWaits_ThenItStartsOnceAndTheRunEnds (AI-1154)", async () => {
    await tracker.updateProject(ai, { runsAtOnce: 2 });
    for (const id of ["a-build", "b-build", "c-build"]) putCase(buildCase(id));
    const run = await evals.start(ANDY, { cases: [] });
    expect(run.cases.map((c) => c.state)).toEqual(["running", "running", "waiting"]);

    const [a, b] = [await task(run.cases[0]!.runId!), await task(run.cases[1]!.runId!)];
    await Promise.all([report(a), report(b)]);
    const after = (await store.get(run.id))!;
    expect(after.cases.map((c) => c.state)).toEqual(["passed", "passed", "running"]);
    const started = (await runStore.listActive(ai)).filter((r) => r.evalCase?.caseId === "c-build");
    expect(started.map((r) => r.id)).toEqual([after.cases[2]!.runId]);

    await report(await task(after.cases[2]!.runId!));
    expect((await store.get(run.id))!.status).toBe("finished");
  });

  it.each([
    { minutes: 61, state: "failed", status: "finished" },
    { minutes: 59, state: "running", status: "running" },
  ])(
    "GivenAClaimNeverWrittenBack_WhenTheNextRunStartsAfter$minutes Minutes_ThenTheCaseIs$state (AI-1154)",
    async ({ minutes, state, status }) => {
      putCase(buildCase("a-build"));
      const run = await evals.start(ANDY, { cases: [] });
      const cases = [{ ...run.cases[0]!, runId: null }];
      await store.put({ ...run, cases }, run.updatedAt);
      now = new Date(now.getTime() + minutes * 60_000);

      await evals.start(ANDY, { cases: [] }).catch(() => null);

      const after = (await store.get(run.id))!;
      expect(after.cases[0]!.state).toBe(state);
      expect(after.status).toBe(status);
    },
  );

  it("GivenAnotherCaseOnlyClaimed_WhenACaseHitsTheCap_ThenItFailsInsteadOfWaitingForever (AI-1154)", async () => {
    await tracker.updateProject(ai, { runsAtOnce: 3 });
    for (const id of ["a-build", "b-build", "c-build"]) putCase(buildCase(id));
    const run = await evals.start(ANDY, { cases: [] });
    const [a, b, c] = run.cases as [TaskEvalCaseResult, TaskEvalCaseResult, TaskEvalCaseResult];
    const waiting = { ...b, state: "waiting" as const, runId: null, projectId: null };
    const claimed = { ...c, runId: null };
    await store.put({ ...run, cases: [a, waiting, claimed] }, run.updatedAt);
    vi.spyOn(runs, "startEvalCase").mockRejectedValue(new DomainError("run_limit", "cap full"));

    await report(await task(a.runId!));

    expect((await store.get(run.id))!.cases.map((x) => x.state)).toEqual([
      "passed",
      "failed",
      "running",
    ]);
  });

  it("GivenAnUnexpectedStartError_WhenACaseStarts_ThenTheClaimIsFreed (AI-1157)", async () => {
    putCase(buildCase("a-build"));
    vi.spyOn(runs, "startEvalCase").mockRejectedValue(new Error("store down"));

    await expect(evals.start(ANDY, { cases: [] })).rejects.toThrow("store down");

    const [saved] = await store.listRecent(5);
    expect(saved!.cases[0]).toMatchObject({ state: "waiting", runId: null });
  });

  it("GivenTheResetWriteFails_WhenAnUnexpectedStartErrorHits_ThenTheStartErrorIsRethrown (AI-1157)", async () => {
    putCase(buildCase("a-build"));
    vi.spyOn(runs, "startEvalCase").mockRejectedValue(new Error("store down"));
    const put = store.put.bind(store);
    let calls = 0;
    vi.spyOn(store, "put").mockImplementation(async (...args) => {
      if (++calls > 2) throw new Error("write failed");
      return put(...args);
    });

    await expect(evals.start(ANDY, { cases: [] })).rejects.toThrow("store down");
  });

  it("GivenACaseWithItsOwnChecks_WhenItStarts_ThenThePromptAndTheGradersUseThem (AI-1154)", async () => {
    const checks = ["pnpm exec vitest run packages/domain", "pnpm -r --if-present typecheck"];
    putCase(buildCase("a-build", { checks }));

    const run = await evals.start(ANDY, { cases: [] });
    const t = await task(run.cases[0]!.runId!);
    expect(t.evalCase?.checks).toEqual(checks);
    expect(t.prompt).toContain("pnpm exec vitest run packages/domain");
    expect(t.prompt).not.toContain("pnpm run --if-present build");
    expect((await runs.context(t.id, t.executor!)).checks).toEqual(checks);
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

    // AI-1154: two cases run at once (the dial is 2); the third, not started, is skipped and
    // the run ends once the running one ends.
    const skipping = (await store.get(run.id))!;
    expect(skipping.status).toBe("running");
    expect(skipping.cases.map((c) => c.state)).toEqual(["passed", "running", "skipped"]);
    expect(skipping.cases[2]!.reason).toMatch(/quota reserve/);
    await report(await task(run.cases[1]!.runId!));
    const stopped = (await store.get(run.id))!;
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toMatch(/80% quota reserve/);
    expect(stopped.cases.map((c) => c.state)).toEqual(["passed", "passed", "skipped"]);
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

  it("GivenTheStoreFailsAfterTheTaskIsCreated_WhenACaseStarts_ThenTheTaskIsFailedNotLeftRunning", async () => {
    const project = (await tracker.getProject(ai))!;
    const c = parseCase("a", JSON.stringify(buildCase("a")));
    if (!("case" in c)) throw new Error("bad case");
    const create = runStore.create.bind(runStore);
    let created = false;
    vi.spyOn(runStore, "create").mockImplementation(async (r) => {
      const made = await create(r);
      created = true;
      return made;
    });
    const listActive = runStore.listActive.bind(runStore);
    vi.spyOn(runStore, "listActive").mockImplementation(async (id) => {
      if (created) throw new Error("store down");
      return listActive(id);
    });
    await expect(runs.startEvalCase("e1", c.case, project)).rejects.toThrow("store down");
    vi.restoreAllMocks();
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

  it("GivenARunStarts_ThenItStoresThePlatformCommitOnMainAsItsHarnessCommit", async () => {
    putCase(buildCase("a-build"));
    host.branches.set(`${PLATFORM.fullName}#main`, sha("c"));
    const run = await evals.start(ANDY, { cases: [] });
    expect((await store.get(run.id))!).toMatchObject({
      harnessSha: sha("c"),
      pullRequest: null,
      mergedAt: null,
    });
  });

  it("GivenASameRepoBranch_WhenARunStartsOnIt_ThenEachCaseReadsItsProcedureAtTheBranchTipAndTheCasesComeFromMain", async () => {
    putCase(buildCase("a-build"));
    host.branches.set(`${PLATFORM.fullName}#main`, sha("c"));
    host.branches.set(`${PLATFORM.fullName}#AI-883/try`, sha("d"));
    runs.setProcedureSha(sha("e"));
    const readFile = vi.spyOn(host, "readFile");

    const run = await evals.start(ANDY, { cases: [], branch: "AI-883/try" });

    expect(run).toMatchObject({ status: "running", branch: "AI-883/try", harnessSha: sha("d") });
    // The case files are read from the default branch, never the named one.
    // (The fake's readFile ignores its ref, so the call's third argument is read untyped.)
    const refs = readFile.mock.calls.map((call) => (call as unknown[])[2]);
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((ref) => ref === "main")).toBe(true);
    const t = await task(run.cases[0]!.runId!);
    expect(t.evalCase?.procedureSha).toBe(sha("d"));
    const context = await runs.context(t.id, t.executor!);
    expect(context).toMatchObject({ procedureSha: sha("d"), eval: { baseSha: sha("a") } });
  });

  it("GivenNoBranchOrTheDefaultBranch_WhenARunStarts_ThenItIsAMainRunOnTheControlPlanesProcedures", async () => {
    putCase(buildCase("a-build"));
    runs.setProcedureSha(sha("e"));
    const run = await evals.start(ANDY, { cases: [], branch: "main" });
    expect(run.branch).toBeNull();
    const t = await task(run.cases[0]!.runId!);
    expect(t.evalCase?.procedureSha).toBeNull();
    expect((await runs.context(t.id, t.executor!)).procedureSha).toBe(sha("e"));
  });

  it("GivenABranchTheRepoHasNot_WhenARunStarts_ThenRefusedSayingWhyAndNothingRuns", async () => {
    putCase(buildCase("a-build"));
    // A fork's branch is never a branch of the platform repo, so it reads as missing.
    await expect(evals.start(ANDY, { cases: [], branch: "fork-only" })).rejects.toThrow(
      /no branch fork-only on albernhagen\/andy-intelligence.*never one from a fork/,
    );
    expect(await evals.list(ANDY)).toEqual([]);
    expect(await runStore.listActive(ai)).toEqual([]);
  });

  it("GivenTheCodeHostFailsToNameTheCommit_WhenARunStarts_ThenItStartsWithNoHarnessCommit", async () => {
    putCase(buildCase("a-build"));
    vi.spyOn(host, "branchSha").mockRejectedValueOnce(new Error("GitHub is down"));
    const run = await evals.start(ANDY, { cases: [] });
    expect(run).toMatchObject({ status: "running", harnessSha: null });
  });

  it("GivenABranchRunThatPassed_WhenItsPrMerges_ThenTheNextRunIsJudgedAgainstIt", async () => {
    putCase(buildCase("a-build"));
    const main = await evals.start(ANDY, { cases: [] });
    await report(await task(main.cases[0]!.runId!), { costUsd: 1 });
    // A PR run, compared with main: it holds up, so it passes.
    now = new Date(now.getTime() + 60_000);
    const branch = await evals.start(ANDY, { cases: [] });
    const stored = (await store.get(branch.id))!;
    await store.put({ ...stored, pullRequest: 42, harnessSha: sha("b") }, stored.updatedAt);
    await report(await task(branch.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(branch.id))!.verdict).toMatchObject({
      state: "passed",
      baselineRunId: main.id,
    });

    // Another repo's PR 42, and an unmerged PR, change nothing.
    expect(await evals.pullRequestMerged(MEDI.fullName, 42, sha("b"), now.toISOString())).toBe(
      false,
    );
    now = new Date(now.getTime() + 60_000);
    const next = await evals.start(ANDY, { cases: [] });
    await report(await task(next.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(next.id))!.verdict?.baselineRunId).toBe(main.id);

    now = new Date(now.getTime() + 60_000);
    expect(await evals.pullRequestMerged(PLATFORM.fullName, 42, sha("b"), now.toISOString())).toBe(
      true,
    );
    expect(await evals.pullRequestMerged(PLATFORM.fullName, 42, sha("b"), now.toISOString())).toBe(
      false,
    );
    expect((await store.get(branch.id))!.mergedAt).toBe(now.toISOString());
    now = new Date(now.getTime() + 60_000);
    const after = await evals.start(ANDY, { cases: [] });
    await report(await task(after.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(after.id))!.verdict?.baselineRunId).toBe(branch.id);
  });

  it("GivenABranchRunThatFailed_WhenItsPrMerges_ThenItIsNotMainsBaseline", async () => {
    putCase(buildCase("a-build"));
    const main = await evals.start(ANDY, { cases: [] });
    await report(await task(main.cases[0]!.runId!), { costUsd: 1 });
    now = new Date(now.getTime() + 60_000);
    const branch = await evals.start(ANDY, { cases: [] });
    const stored = (await store.get(branch.id))!;
    await store.put({ ...stored, pullRequest: 42, harnessSha: sha("b") }, stored.updatedAt);
    await report(await task(branch.cases[0]!.runId!), {
      evalGrade: { ...GOOD_GRADE, criteria: [{ met: false, why: "No cost line." }] },
    });
    expect((await store.get(branch.id))!.verdict?.state).toBe("failed");

    expect(await evals.pullRequestMerged(PLATFORM.fullName, 42, sha("b"), now.toISOString())).toBe(
      false,
    );
    expect((await store.get(branch.id))!.mergedAt).toBeNull();
  });

  it("GivenABranchRunThatPassed_WhenItsPrMergesAtALaterCommit_ThenItIsNotMainsBaseline", async () => {
    putCase(buildCase("a-build"));
    const main = await evals.start(ANDY, { cases: [] });
    await report(await task(main.cases[0]!.runId!), { costUsd: 1 });
    now = new Date(now.getTime() + 60_000);
    const branch = await evals.start(ANDY, { cases: [] });
    const stored = (await store.get(branch.id))!;
    await store.put({ ...stored, pullRequest: 42, harnessSha: sha("b") }, stored.updatedAt);
    await report(await task(branch.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(branch.id))!.verdict?.state).toBe("passed");

    // A push after the run: the PR merges at a head the run never tested.
    const at = now.toISOString();
    expect(await evals.pullRequestMerged(PLATFORM.fullName, 42, sha("d"), at)).toBe(false);
    expect((await store.get(branch.id))!.mergedAt).toBeNull();
    now = new Date(now.getTime() + 60_000);
    const after = await evals.start(ANDY, { cases: [] });
    await report(await task(after.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(after.id))!.verdict?.baselineRunId).toBe(main.id);
  });

  it("GivenABranchRunStillGoing_WhenItsPrMergesAndThenItPasses_ThenTheNextRunIsJudgedAgainstIt", async () => {
    putCase(buildCase("a-build"));
    const main = await evals.start(ANDY, { cases: [] });
    await report(await task(main.cases[0]!.runId!), { costUsd: 1 });
    now = new Date(now.getTime() + 60_000);
    const branch = await evals.start(ANDY, { cases: [] });
    const stored = (await store.get(branch.id))!;
    await store.put({ ...stored, pullRequest: 42, harnessSha: sha("b") }, stored.updatedAt);

    const mergedAt = now.toISOString();
    expect(await evals.pullRequestMerged(PLATFORM.fullName, 42, sha("b"), mergedAt)).toBe(true);
    now = new Date(now.getTime() + 60_000);
    await report(await task(branch.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(branch.id))!).toMatchObject({
      status: "finished",
      verdict: { state: "passed", baselineRunId: main.id },
      mergedAt,
    });

    now = new Date(now.getTime() + 60_000);
    const after = await evals.start(ANDY, { cases: [] });
    await report(await task(after.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(after.id))!.verdict?.baselineRunId).toBe(branch.id);
  });

  it("GivenABranchRunStillGoing_WhenItsPrMergesAndThenItFails_ThenItIsNotMainsBaseline", async () => {
    putCase(buildCase("a-build"));
    const main = await evals.start(ANDY, { cases: [] });
    await report(await task(main.cases[0]!.runId!), { costUsd: 1 });
    now = new Date(now.getTime() + 60_000);
    const branch = await evals.start(ANDY, { cases: [] });
    const stored = (await store.get(branch.id))!;
    await store.put({ ...stored, pullRequest: 42, harnessSha: sha("b") }, stored.updatedAt);

    const at = now.toISOString();
    expect(await evals.pullRequestMerged(PLATFORM.fullName, 42, sha("b"), at)).toBe(true);
    await report(await task(branch.cases[0]!.runId!), {
      evalGrade: { ...GOOD_GRADE, criteria: [{ met: false, why: "No cost line." }] },
    });
    expect((await store.get(branch.id))!).toMatchObject({
      verdict: { state: "failed" },
      mergedAt: at,
    });

    now = new Date(now.getTime() + 60_000);
    const after = await evals.start(ANDY, { cases: [] });
    await report(await task(after.cases[0]!.runId!), { costUsd: 1 });
    expect((await store.get(after.id))!.verdict?.baselineRunId).toBe(main.id);
  });

  it("GivenMoreCasesThanTheCap_WhenStarted_ThenOnlyTheFirstByIdUpToTheCapRun", async () => {
    const ids = "abcdefghijklmnop".slice(0, TASK_EVAL_LIMITS.casesPerRun + 1).split("");
    for (const id of [...ids].reverse()) putCase(buildCase(id));
    const run = await evals.start(ANDY, { cases: [] });
    expect(run.cases.map((c) => c.caseId)).toEqual(ids.slice(0, TASK_EVAL_LIMITS.casesPerRun));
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
