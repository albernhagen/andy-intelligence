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
import type { EvalPullRequest } from "./task-eval-prs";
import { TASK_EVAL_CASES_DIR, TaskEvalService } from "./task-evals";
import { WorkflowExecutor, buildOutput } from "./test-executor";

/** AI-884 (ADR-0401): a platform PR that changes the agent tool or procedures starts a run. */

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

const buildCase = (id: string) => ({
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
});

let now: Date;
const clock = () => now;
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

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  now = new Date("2026-12-10T01:00:00.000Z");
  const tracker = new InMemoryWorkTracker(clock);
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
  const ai = await tracker.createProject({ name: "AI", key: "AI", repos: [PLATFORM.fullName] });
  await tracker.updateProject(ai.id, { buildEnabled: true, runsAtOnce: 2 });
});

describe("a platform PR that changes the harness (AI-884)", () => {
  const pr = (number: number, head: string, over: Partial<EvalPullRequest> = {}) => ({
    number,
    state: "open" as const,
    draft: false,
    fromFork: false,
    intoDefaultBranch: true,
    headSha: head,
    ...over,
  });
  /** The fake host's PR, with its changed paths, so `getPullRequest` and the files read it. */
  const hostPr = (p: ReturnType<typeof pr>, paths: string[]) =>
    host.pullRequests.set(p.number, {
      pullRequest: {
        ...p,
        title: "A procedure change",
        bodyFirstLine: "",
        headRef: `AI-1/pr-${p.number}`,
        baseRef: "main",
        url: `https://github.com/${PLATFORM.fullName}/pull/${p.number}`,
      },
      files: { items: paths.map((path) => ({ path, previousPath: null })), complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
  const atReserve = () =>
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

  beforeEach(() => putCase(buildCase("a-build")));

  it("GivenAReadySameRepoPrChangingAProcedure_WhenUpdated_ThenOneRunStartsOnItsHeadWithItsProcedures", async () => {
    const p = pr(7, sha("b"));
    hostPr(p, ["platform/procedures/build.md", "README.md"]);

    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/^started e\d+/);

    const [run] = await evals.list(ANDY);
    expect(run).toMatchObject({
      status: "running",
      startedBy: "system",
      pullRequest: 7,
      harnessSha: sha("b"),
      branch: null,
      trigger: "Platform PR #7 changed agent tool or procedure files",
    });
    const t = await task(run!.cases[0]!.runId!);
    expect(t.evalCase?.procedureSha).toBe(sha("b"));
    // The same head again (a reopen, a second delivery) starts nothing more.
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toBe(
      "no run: this head already has one",
    );
    expect(await evals.list(ANDY)).toHaveLength(1);
  });

  it.each([
    ["platform/evals/tasks/a-build.json"],
    [".github/workflows/claude-executor.yml"],
    ["scripts/executor-run.mjs"],
  ])("GivenAPrChanging%s_WhenUpdated_ThenARunStarts", async (path) => {
    const p = pr(8, sha("b"));
    hostPr(p, [path]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/^started/);
  });

  it("GivenAPrChangingNoHarnessPath_WhenUpdated_ThenNoRunStarts", async () => {
    const p = pr(9, sha("b"));
    hostPr(p, [
      "apps/api/src/main.ts",
      "platform/procedures-old.md",
      "scripts/executor/x.mjs",
      ".github/workflows/ci.yml",
    ]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toBe(
      "no run: no agent tool or procedure file changed",
    );
    expect(await evals.list(ANDY)).toEqual([]);
  });

  it("GivenAPrWhoseChangedFilesAreCutShort_WhenUpdated_ThenARunStarts", async () => {
    const p = pr(10, sha("b"));
    hostPr(p, ["apps/api/src/main.ts"]);
    host.pullRequests.get(10)!.files.complete = false;
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/^started/);
  });

  it.each([
    ["a draft", { draft: true }, "the PR is a draft"],
    ["from a fork", { fromFork: true }, "the PR comes from a fork"],
    ["closed", { state: "closed" as const }, "the PR isn't open"],
    ["into another branch", { intoDefaultBranch: false }, "doesn't target the default branch"],
  ])("GivenAHarnessPr%s_WhenUpdated_ThenNoRunStarts", async (_what, over, why) => {
    const p = pr(11, sha("b"), over);
    hostPr(p, ["platform/procedures/build.md"]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toContain(why);
    expect(await evals.list(ANDY)).toEqual([]);
  });

  it("GivenAnotherReposPr_WhenUpdated_ThenNoRunStarts", async () => {
    const p = pr(12, sha("b"));
    hostPr(p, ["platform/procedures/build.md"]);
    expect(await evals.pullRequestUpdated(MEDI.fullName, p)).toBe("not the platform repo");
    expect(await evals.list(ANDY)).toEqual([]);
  });

  it("GivenTheQuotaAtItsReserve_WhenAHarnessPrIsUpdated_ThenNoRunStarts", async () => {
    const p = pr(13, sha("b"));
    hostPr(p, ["platform/procedures/build.md"]);
    await atReserve();
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/80% quota reserve/);
    expect(await evals.list(ANDY)).toEqual([]);
  });

  it("GivenTwoPushesDuringItsRun_WhenTheRunEnds_ThenOneMoreRunStartsOnTheNewestHead", async () => {
    const first = pr(14, sha("b"));
    hostPr(first, ["platform/procedures/build.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, first);
    const [run] = await evals.list(ANDY);

    for (const head of [sha("c"), sha("e")]) {
      const pushed = pr(14, head);
      hostPr(pushed, ["platform/procedures/build.md"]);
      expect(await evals.pullRequestUpdated(PLATFORM.fullName, pushed)).toBe(
        `waiting on ${run!.id}`,
      );
    }
    expect((await store.get(run!.id))!.waitingPullRequests).toEqual([14]);
    expect(await evals.list(ANDY)).toHaveLength(1);

    now = new Date(now.getTime() + 60_000);
    await report(await task(run!.cases[0]!.runId!));

    const runs = await evals.list(ANDY);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toMatchObject({ status: "running", pullRequest: 14, harnessSha: sha("e") });
    expect(runs[1]).toMatchObject({ id: run!.id, status: "finished", harnessSha: sha("b") });
  });

  it("GivenAPrWaitingOnAnotherRun_WhenItTurnsDraftBeforeThatRunEnds_ThenNothingStarts", async () => {
    const main = await evals.start(ANDY, { cases: [] });
    const p = pr(15, sha("b"));
    hostPr(p, ["platform/evals/tasks/a-build.json"]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toBe(`waiting on ${main.id}`);
    hostPr({ ...p, draft: true }, ["platform/evals/tasks/a-build.json"]);

    await report(await task(main.cases[0]!.runId!));

    expect(await evals.list(ANDY)).toHaveLength(1);
  });

  it("GivenTwoPrsWaiting_WhenTheRunEnds_ThenTheFirstStartsAndTheSecondWaitsOnIt", async () => {
    const main = await evals.start(ANDY, { cases: [] });
    const a = pr(16, sha("b"));
    const b = pr(17, sha("c"));
    hostPr(a, ["platform/procedures/build.md"]);
    hostPr(b, ["scripts/executor-prompt.mjs"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, a);
    await evals.pullRequestUpdated(PLATFORM.fullName, b);

    now = new Date(now.getTime() + 60_000);
    await report(await task(main.cases[0]!.runId!));

    const [next] = await evals.list(ANDY);
    expect(next).toMatchObject({ pullRequest: 16, waitingPullRequests: [17] });
  });
});
