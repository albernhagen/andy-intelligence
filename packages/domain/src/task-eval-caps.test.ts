import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  type Run,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { TASK_EVAL_CASES_DIR, parseCase } from "./task-eval-case-files";
import { NO_SLOT_STOP } from "./task-eval-checks";
import { TaskEvalService } from "./task-evals";
import { WorkflowExecutor, buildOutput } from "./test-executor";

/** AI-1450: eval cases wait for a free task slot, and one that never ran isn't a failure. */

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

const buildCase = (id: string, project = "AI") => ({
  id,
  step: "build",
  project,
  why: "A small build with tests.",
  baseSha: sha("a"),
  knownGoodSha: sha("b"),
  ticket: {
    key: `${project}-424`,
    title: "Show cost on tickets",
    body: "Body",
    acceptanceCriteria: ["The ticket page shall show its cost."],
    size: "S",
  },
  hiddenTests: ["packages/domain/src/cost.test.ts"],
});

describe("TaskEvalService at a task limit (AI-1450)", () => {
  const START = Date.parse("2026-12-10T01:00:00.000Z");
  let now = new Date(START);
  const clock = () => now;
  const hoursLater = (hours: number) => {
    now = new Date(START + hours * 60 * 60_000);
  };
  let tracker: InMemoryWorkTracker;
  let runStore: InMemoryRunStore;
  let host: InMemoryCodeHost;
  let quota: InMemoryQuotaStore;
  let store: InMemoryTaskEvalStore;
  let runs: RunService;
  let evals: TaskEvalService;
  let ai: string;
  let medi: string;

  const putCase = (c: { id: string }) =>
    host.files.set(`${TASK_EVAL_CASES_DIR}/${c.id}.json`, JSON.stringify(c));
  const task = async (runId: string) => (await runStore.get(runId))!;
  const report = async (run: Run) =>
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
      evalGrade: {
        checks: { passed: true, failedCheck: null, problem: null },
        criteria: [{ met: true, why: "The diff adds the cost line." }],
        problem: null,
      },
    } as never);
  /** An agent task of AI outside the run under test, so it holds one of the project's slots. */
  const takeASlot = async () => {
    const parsed = parseCase("other", JSON.stringify(buildCase("other")));
    if ("problem" in parsed) throw new Error(parsed.problem);
    return runs.startEvalCase("another", parsed.case, (await tracker.getProject(ai))!);
  };
  const reachTheReserve = () =>
    quota.save([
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

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date(START);
    tracker = new InMemoryWorkTracker(clock);
    runStore = new InMemoryRunStore(clock);
    host = new InMemoryCodeHost([PLATFORM, MEDI], clock);
    quota = new InMemoryQuotaStore();
    store = new InMemoryTaskEvalStore();
    runs = new RunService(tracker, runStore, new WorkflowExecutor(host), clock);
    let ids = 0;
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
    await tracker.updateProject(ai, { buildEnabled: true, runsAtOnce: 1 });
    medi = (await tracker.createProject({ name: "medi", key: "MEDI", repos: [MEDI.fullName] })).id;
    await tracker.updateProject(medi, { buildEnabled: true, runsAtOnce: 1 });
  });

  it("GivenTheDialFullBeforeTheRun_WhenASlotFrees_ThenTheHourlyAskStartsTheWaitingCases (AI-1450)", async () => {
    const other = await takeASlot();
    putCase(buildCase("a-build"));
    putCase(buildCase("b-build"));

    const run = await evals.start(ANDY, { cases: [] });
    expect(run.status).toBe("running");
    expect(run.cases.map((c) => [c.state, c.reason])).toEqual([
      ["waiting", null],
      ["waiting", null],
    ]);
    // The slot is still taken: they keep waiting.
    await evals.startWeekly();
    expect((await store.get(run.id))!.cases.map((c) => c.state)).toEqual(["waiting", "waiting"]);

    await report(other);
    await evals.startWeekly();
    const resumed = (await store.get(run.id))!;
    expect(resumed.cases.map((c) => c.state)).toEqual(["running", "waiting"]);

    await report(await task(resumed.cases[0]!.runId!));
    await report(await task((await store.get(run.id))!.cases[1]!.runId!));
    const done = (await store.get(run.id))!;
    expect(done).toMatchObject({ status: "finished", verdict: { passRate: 100 } });
  });

  it("GivenTheFirstCaseHeldByItsProjectsDial_WhenTheRunStarts_ThenAnotherProjectsCaseStarts (AI-1450)", async () => {
    await takeASlot();
    putCase(buildCase("a-build"));
    putCase(buildCase("b-medi", "MEDI"));

    const run = await evals.start(ANDY, { cases: [] });

    expect(run.cases.map((c) => c.state)).toEqual(["waiting", "running"]);
  });

  it("GivenACaseThatCouldntStart_WhenTheRunFinishes_ThenThePassRateLeavesItOut (AI-1450)", async () => {
    await tracker.updateProject(medi, { buildEnabled: false });
    putCase(buildCase("a-build"));
    putCase(buildCase("b-medi", "MEDI"));
    const run = await evals.start(ANDY, { cases: [] });
    expect(run.cases[1]).toMatchObject({ state: "failed", runId: null });

    await report(await task(run.cases[0]!.runId!));

    expect((await store.get(run.id))!).toMatchObject({
      status: "finished",
      verdict: { passRate: 100 },
    });
  });

  it("GivenAWaitingRunAtTheQuotaReserve_WhenTheHourlyAskComes_ThenItsCasesAreSkippedNotFailed (AI-1450)", async () => {
    await takeASlot();
    putCase(buildCase("a-build"));
    const run = await evals.start(ANDY, { cases: [] });
    await reachTheReserve();

    await evals.startWeekly();

    expect((await store.get(run.id))!).toMatchObject({
      status: "stopped",
      verdict: null,
      cases: [{ state: "skipped" }],
    });
  });

  it("GivenNoFreeSlotForADay_WhenTheHourlyAskComes_ThenTheRunStopsWithItsCasesSkipped (AI-1450)", async () => {
    await takeASlot();
    putCase(buildCase("a-build"));
    const run = await evals.start(ANDY, { cases: [] });

    // A task past its deadline frees its slot, so each ask finds a newer one holding it.
    hoursLater(23);
    await takeASlot();
    await evals.startWeekly();
    expect((await store.get(run.id))!).toMatchObject({
      status: "running",
      cases: [{ state: "waiting" }],
    });

    hoursLater(24);
    await evals.startWeekly();

    expect((await store.get(run.id))!).toMatchObject({
      status: "stopped",
      stopReason: NO_SLOT_STOP,
      verdict: null,
      cases: [{ state: "skipped", reason: NO_SLOT_STOP }],
    });
  });

  it("GivenARunOlderThanADay_WhenASlotIsFree_ThenTheHourlyAskStartsItsCaseInsteadOfGivingUp (AI-1450)", async () => {
    const other = await takeASlot();
    putCase(buildCase("a-build"));
    const run = await evals.start(ANDY, { cases: [] });
    await report(other);

    hoursLater(25);
    await evals.startWeekly();

    expect((await store.get(run.id))!).toMatchObject({
      status: "running",
      cases: [{ state: "running" }],
    });
  });
});
