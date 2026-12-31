import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  TASK_EVAL_LIMITS,
  TaskEvalConfiguration,
  type Run,
} from "@andy/contracts";
import { taskEvalRun } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { TASK_EVAL_CASES_DIR } from "./task-eval-case-files";
import { comparisonProblem, comparisonScores } from "./task-eval-comparisons";
import { TaskEvalService, lastMainRunOf, mainBaselineOf } from "./task-evals";
import { WorkflowExecutor, buildOutput } from "./test-executor";

/** AI-1193: comparison runs, each case once per named configuration. */

const PLATFORM = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const ANDY = "user:andy" as const;
const GOOD_GRADE = {
  checks: { passed: true, failedCheck: null, problem: null },
  criteria: [{ met: true, why: "Met." }],
  problem: null,
};
const buildCase = (id: string, base = "a") => ({
  id,
  step: "build",
  project: "AI",
  why: "A small build.",
  baseSha: sha(base),
  knownGoodSha: sha("b"),
  ticket: {
    key: "AI-424",
    title: "Show cost on tickets",
    acceptanceCriteria: ["The ticket page shall show its cost."],
  },
  hiddenTests: ["packages/domain/src/cost.test.ts"],
});
const config = (name: string, model: string, over: Record<string, unknown> = {}) =>
  TaskEvalConfiguration.parse({ name, build: { model, ...over } });
const OPUS = config("opus-high", "opus", { effort: "high" });
const SONNET = config("sonnet", "sonnet");

describe("comparisonProblem", () => {
  it("GivenNoConfigurations_WhenChecked_ThenANormalRunIsFine", () => {
    expect(comparisonProblem([], 5)).toBeNull();
  });

  it("GivenOneConfigurationOrARepeatedName_WhenChecked_ThenRefusedSayingWhy", () => {
    expect(comparisonProblem([OPUS], 1)).toMatch(/two or more configurations/);
    expect(comparisonProblem([OPUS, OPUS], 1)).toMatch(/two configurations are named opus-high/);
  });

  it("GivenARouteBilledPerUse_WhenChecked_ThenRefusedNamingTheConfigurationAndStep", () => {
    const paid = TaskEvalConfiguration.parse({
      name: "api",
      fix: { provider: "claude-api", model: "opus" },
    });
    expect(comparisonProblem([OPUS, paid], 1)).toBe(
      "configuration api's fix route (claude-api) bills per use; task evals run on the subscription only",
    );
  });

  it("GivenMoreTasksThanTheCap_WhenChecked_ThenRefusedWithTheCap", () => {
    const third = config("haiku", "haiku");
    expect(comparisonProblem([OPUS, SONNET], 5)).toBeNull();
    expect(comparisonProblem([OPUS, SONNET, third], 5)).toMatch(
      new RegExp(
        `at most ${TASK_EVAL_LIMITS.comparisonTasks} agent tasks; 5 cases under 3 configurations would run 15`,
      ),
    );
  });
});

describe("comparison runs (AI-1193)", () => {
  let now: Date;
  const clock = () => now;
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let quota: InMemoryQuotaStore;
  let store: InMemoryTaskEvalStore;
  let runs: RunService;
  let evals: TaskEvalService;
  let ids = 0;

  const putCase = (c: { id: string }) =>
    host.files.set(`${TASK_EVAL_CASES_DIR}/${c.id}.json`, JSON.stringify(c));
  const task = async (runId: string) => (await runStore.get(runId))!;
  const report = async (run: Run, costUsd: number, over: Record<string, unknown> = {}) =>
    runs.report(run.id, run.executor!, {
      status: "succeeded",
      summary: "Done.",
      tokensIn: 10,
      tokensOut: 5,
      costUsd,
      output: buildOutput,
      usage: {
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        turns: 12,
        wallMs: 60_000,
      },
      evalGrade: GOOD_GRADE,
      ...over,
    } as never);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-10T01:00:00.000Z");
    tracker = new InMemoryWorkTracker(clock);
    runStore = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([PLATFORM], clock);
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
    const ai = await tracker.createProject({ name: "AI", key: "AI", repos: [PLATFORM.fullName] });
    await tracker.updateProject(ai.id, { buildEnabled: true, runsAtOnce: 4 });
  });

  it("GivenTwoConfigurations_WhenStarted_ThenEveryCaseRunsUnderEachFromItsPinnedCommit", async () => {
    putCase(buildCase("a-build", "a"));
    putCase(buildCase("b-build", "c"));

    const run = await evals.start(ANDY, { cases: [], configurations: [OPUS, SONNET] });

    expect(run.configurations.map((c) => c.name)).toEqual(["opus-high", "sonnet"]);
    expect(run.cases.map((c) => [c.caseId, c.configuration, c.state, c.model, c.effort])).toEqual([
      ["a-build", "opus-high", "running", "opus", "high"],
      ["a-build", "sonnet", "running", "sonnet", null],
      ["b-build", "opus-high", "running", "opus", "high"],
      ["b-build", "sonnet", "running", "sonnet", null],
    ]);
    const tasks = await Promise.all(run.cases.map((c) => task(c.runId!)));
    expect(tasks.map((t) => [t.route.model, t.evalCase?.baseSha])).toEqual([
      ["opus", sha("a")],
      ["sonnet", sha("a")],
      ["opus", sha("c")],
      ["sonnet", sha("c")],
    ]);
    expect(tasks[0]!.route).toMatchObject({
      harness: "claude-code",
      provider: "claude-sub",
      effort: "high",
    });
  });

  it("GivenAComparisonThatEnds_WhenRead_ThenEachConfigurationHasItsPassRateCostAndTimeAndNoVerdict", async () => {
    putCase(buildCase("a-build"));
    const run = await evals.start(ANDY, { cases: [], configurations: [OPUS, SONNET] });

    await report(await task(run.cases[0]!.runId!), 2, { model: "claude-opus-9-1" });
    await report(await task(run.cases[1]!.runId!), 1, {
      evalGrade: { ...GOOD_GRADE, checks: { passed: false, failedCheck: "test", problem: null } },
    });

    const done = (await store.get(run.id))!;
    expect(done.status).toBe("finished");
    expect(done.verdict).toBeNull();
    expect(done.routeKey).toBeNull();
    // AI-1422: the version the executor reported, beside the family name.
    expect(done.cases[0]).toMatchObject({ model: "opus", modelVersion: "claude-opus-9-1" });
    expect(done.cases[0]!.costUsd).toBeGreaterThan(0);
    expect(done.comparison).toEqual([
      {
        name: "opus-high",
        cases: 1,
        passed: 1,
        skipped: 0,
        passRate: 100,
        // All the configuration's cost over its passed cases, at API prices.
        costPerPassedUsd: expect.closeTo(done.cases[0]!.costUsd!, 4),
        seconds: 60,
      },
      {
        name: "sonnet",
        cases: 1,
        passed: 0,
        skipped: 0,
        passRate: 0,
        costPerPassedUsd: null,
        seconds: 60,
      },
    ]);
    // Never main's baseline, never the run a weekly check compares main's tip with.
    expect(mainBaselineOf("other", done.routeKey ?? "", [done])).toBeNull();
    expect(lastMainRunOf([done])).toBeNull();
    expect(done.pullRequest).toBeNull();
  });

  it("GivenAComparisonRefused_WhenStarted_ThenNothingRuns", async () => {
    putCase(buildCase("a-build"));
    const paid = config("api", "opus", { provider: "claude-api" });

    await expect(evals.start(ANDY, { cases: [], configurations: [OPUS, paid] })).rejects.toThrow(
      /bills per use/,
    );
    await expect(evals.start(ANDY, { cases: [], configurations: [OPUS] })).rejects.toThrow(
      /two or more/,
    );
    expect(await store.listRecent(5)).toEqual([]);
    expect(await runStore.listActive((await tracker.listProjects())[0]!.id)).toEqual([]);
  });

  it("GivenTheQuotaReserve_WhenTheNextCaseWouldStart_ThenTheRestAreSkippedAndTheComparisonStopsListingThem", async () => {
    const ai = (await tracker.listProjects())[0]!.id;
    await tracker.updateProject(ai, { runsAtOnce: 1 });
    putCase(buildCase("a-build"));
    const run = await evals.start(ANDY, { cases: [], configurations: [OPUS, SONNET] });
    expect(run.cases.map((c) => c.state)).toEqual(["running", "waiting"]);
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

    await report(await task(run.cases[0]!.runId!), 1);

    const stopped = (await store.get(run.id))!;
    expect(stopped.status).toBe("stopped");
    expect(stopped.stopReason).toMatch(/80% quota reserve/);
    expect(stopped.cases.map((c) => [c.configuration, c.state])).toEqual([
      ["opus-high", "passed"],
      ["sonnet", "skipped"],
    ]);
    expect(stopped.comparison?.[1]).toMatchObject({ name: "sonnet", skipped: 1, passRate: null });
  });
});

describe("comparisonScores", () => {
  it("GivenAStepWithNoRoute_WhenScored_ThenItsCasesStillCount", () => {
    const run = taskEvalRun({ configurations: [OPUS, SONNET] });
    const scores = comparisonScores({
      ...run,
      cases: run.cases.map((c) => ({ ...c, configuration: "sonnet", state: "skipped" })),
    });
    expect(scores.map((s) => [s.name, s.cases, s.skipped])).toEqual([
      ["opus-high", 0, 0],
      ["sonnet", 1, 1],
    ]);
  });

  it("GivenACaseThatNeverRan_WhenScored_ThenItCountsAsSkippedNotFailed (AI-1450)", () => {
    const run = taskEvalRun({ configurations: [OPUS, SONNET] });
    const [, sonnet] = comparisonScores({
      ...run,
      cases: run.cases.map((c) => ({ ...c, configuration: "sonnet", state: "failed" })),
    });
    expect(sonnet).toMatchObject({ cases: 1, skipped: 1, passRate: null });
  });
});
