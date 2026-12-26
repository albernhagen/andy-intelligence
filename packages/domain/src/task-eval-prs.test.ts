import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  type Run,
} from "@andy/contracts";
import { taskEvalRun } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DomainError } from "./errors";
import { RunService } from "./runs";
import { startWaitingPr, type EvalPullRequest, type PrRunDeps } from "./task-eval-prs";
import { TASK_EVAL_CASES_DIR } from "./task-eval-case-files";
import { TaskEvalService } from "./task-evals";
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
    headRef: `AI-1/pr-${number}`,
    ...over,
  });
  /** The fake host's PR, with its changed paths, so `getPullRequest` and the files read it. */
  const hostPr = (p: ReturnType<typeof pr>, paths: string[]) =>
    host.pullRequests.set(p.number, {
      pullRequest: {
        ...p,
        title: "A procedure change",
        bodyFirstLine: "",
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
    ["platform/procedures/refine.md"],
    ["platform/procedures/fix.md"],
    ["platform/procedures/build.schema.json"],
    ["AGENTS.md"], // AI-1135: agent rules, laid over the case's checkout
    [".github/AGENTS.md"],
  ])("GivenAPrChanging%s_WhenUpdated_ThenARunStarts", async (path) => {
    const p = pr(8, sha("b"));
    hostPr(p, [path]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/^started/);
  });

  it("GivenAPrChangingNothingARunReads_WhenUpdated_ThenNoRunStarts (AI-1154)", async () => {
    const p = pr(9, sha("b"));
    hostPr(p, [
      "apps/api/src/main.ts",
      "platform/procedures-old.md",
      "platform/procedures/ship-pr.md",
      "platform/evals/tasks/a-build.json",
      ".github/workflows/claude-executor.yml",
      "scripts/executor-run.mjs",
      "scripts/executor-checks.test.mjs",
    ]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toBe(
      "no run: no file an eval run reads from the PR changed",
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
    hostPr(p, ["platform/procedures/build.md"]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toBe(`waiting on ${main.id}`);
    hostPr({ ...p, draft: true }, ["platform/procedures/build.md"]);

    await report(await task(main.cases[0]!.runId!));

    expect(await evals.list(ANDY)).toHaveLength(1);
  });

  it("GivenTwoPrsWaiting_WhenTheRunEnds_ThenTheFirstStartsAndTheSecondWaitsOnIt", async () => {
    const main = await evals.start(ANDY, { cases: [] });
    const a = pr(16, sha("b"));
    const b = pr(17, sha("c"));
    hostPr(a, ["platform/procedures/build.md"]);
    hostPr(b, ["platform/procedures/fix.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, a);
    await evals.pullRequestUpdated(PLATFORM.fullName, b);

    now = new Date(now.getTime() + 60_000);
    await report(await task(main.cases[0]!.runId!));

    const [next] = await evals.list(ANDY);
    expect(next).toMatchObject({ pullRequest: 16, waitingPullRequests: [17] });
  });

  it("GivenAPrPushedOften_WhenItHasStartedThreeRunsIn24Hours_ThenTheFourthHeadStartsNothing", async () => {
    for (const head of [sha("b"), sha("c"), sha("e")]) {
      const p = pr(18, head);
      hostPr(p, ["platform/procedures/build.md"]);
      expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/^started/);
      const [run] = await evals.list(ANDY);
      now = new Date(now.getTime() + 60_000);
      await report(await task(run!.cases[0]!.runId!));
    }
    const fourth = pr(18, sha("f"));
    hostPr(fourth, ["platform/procedures/build.md"]);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, fourth)).toBe(
      "no run: this PR already started 3 runs in 24 hours",
    );

    now = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    expect(await evals.pullRequestUpdated(PLATFORM.fullName, fourth)).toMatch(/^started/);
  });

  it.each([
    [["platform/procedures/build.md"], true],
    // A listing cut short still starts a run, which can't show it read the change.
    [["scripts/executor-prompt.mjs", "platform/evals/tasks/a-build.json"], false],
    [["platform/procedures/fix.schema.json"], true],
  ])(
    "GivenAPrChanging%s_WhenItsPassedRunMerges_ThenItIsMainsBaselineOnlyIfItReadTheChange",
    async (paths, tested) => {
      // A main run first, so the PR run has a baseline to pass against.
      const first = await evals.start(ANDY, { cases: [] });
      now = new Date(now.getTime() + 60_000);
      await report(await task(first.cases[0]!.runId!));
      const p = pr(19, sha("b"));
      hostPr(p, paths);
      if (!tested) host.pullRequests.get(19)!.files.complete = false;
      await evals.pullRequestUpdated(PLATFORM.fullName, p);
      const [prRun] = await evals.list(ANDY);
      expect(prRun!.testsChange).toBe(tested);
      now = new Date(now.getTime() + 60_000);
      await report(await task(prRun!.cases[0]!.runId!));
      expect(
        await evals.pullRequestMerged(PLATFORM.fullName, 19, sha("b"), now.toISOString()),
      ).toBe(true);

      now = new Date(now.getTime() + 60_000);
      const main = await evals.start(ANDY, { cases: [] });
      await report(await task(main.cases[0]!.runId!));

      expect((await store.get(main.id))!.verdict!.baselineRunId).toBe(
        tested ? prRun!.id : first.id,
      );
    },
  );
});

describe("handing waiting PRs on when their follow-up start loses (AI-884)", () => {
  const open = (number: number) => ({
    number,
    state: "open" as const,
    draft: false,
    fromFork: false,
    intoDefaultBranch: true,
    headSha: sha("c"),
    title: "A procedure change",
    bodyFirstLine: "",
    headRef: `AI-1/pr-${number}`,
    baseRef: "main",
    url: `https://github.com/${PLATFORM.fullName}/pull/${number}`,
  });
  let posted: { sha: string; conclusion: string | null; title: string }[] = [];
  const deps = (start: PrRunDeps["start"], reserve = async () => false): PrRunDeps => ({
    store,
    codeHost: host,
    repo: PLATFORM.fullName,
    atQuotaReserve: reserve,
    stamp: () => new Date(now.getTime() + 1000).toISOString(),
    now: clock,
    postCheck: async (sha, c) => {
      posted.push({ sha, conclusion: c.conclusion, title: c.title });
    },
    link: null,
    start,
  });

  beforeEach(() => {
    posted = [];
    for (const n of [16, 17]) {
      host.pullRequests.set(n, {
        pullRequest: open(n),
        files: {
          items: [{ path: "platform/procedures/build.md", previousPath: null }],
          complete: true,
        },
        checks: { items: [], complete: true },
        commits: { items: [], complete: true },
      });
    }
  });

  it.each([
    [
      "is refused: another run is in flight",
      async () => {
        throw new DomainError("run_limit", "an eval run is already in flight");
      },
    ],
    [
      "stops itself: another run started at the same time",
      async () => taskEvalRun({ id: "rival-loser", status: "stopped", pullRequest: 16 }),
    ],
  ])(
    "GivenTwoPrsWaiting_WhenTheFollowUpStart%s_ThenBothWaitOnTheRunInFlight",
    async (_w, start) => {
      const ended = await store.put(
        taskEvalRun({ id: "ended", status: "finished", waitingPullRequests: [16, 17] }),
        null,
      );
      const other = await store.put(
        taskEvalRun({ id: "other", status: "running", waitingPullRequests: [21] }),
        null,
      );

      await startWaitingPr(deps(start), ended);

      expect((await store.get(other.id))!.waitingPullRequests).toEqual([21, 16, 17]);
    },
  );

  it("GivenTheRunInFlightHasRoomForOnlyOne_WhenTwoPrsAreHandedOn_ThenTheOneLeftOutIsLogged", async () => {
    const ended = await store.put(
      taskEvalRun({ id: "ended", status: "finished", waitingPullRequests: [16, 17] }),
      null,
    );
    const full = [21, 22, 23, 24];
    const other = await store.put(
      taskEvalRun({ id: "other", status: "running", waitingPullRequests: full }),
      null,
    );

    await startWaitingPr(
      deps(async () => {
        throw new DomainError("run_limit", "an eval run is already in flight");
      }),
      ended,
    );

    expect((await store.get(other.id))!.waitingPullRequests).toEqual([...full, 16]);
    const logged = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    expect(logged.some((l) => l.includes('"WARNING"') && l.includes("PR #17"))).toBe(true);
    // AI-945: the PR left out doesn't keep a pending check (both heads are sha c here).
    // `AI-1/pr-17` is a ticket-key branch, so an agent's: the skip fails.
    expect(posted).toEqual([{ sha: sha("c"), conclusion: "failure", title: "Eval run skipped" }]);
  });

  it.each([
    [
      "the reserve is met after a start that didn't begin",
      async () => taskEvalRun({ id: "never", status: "stopped", pullRequest: 16 }),
      true,
    ],
    [
      "the start throws",
      async () => {
        throw new Error("store down");
      },
      false,
    ],
  ])(
    "GivenTwoPrsWaiting_When %s_ThenEachGetsACompletedSkipCheck (AI-945)",
    async (_w, start, reserveAfter) => {
      const ended = await store.put(
        taskEvalRun({ id: "ended", status: "finished", waitingPullRequests: [16, 17] }),
        null,
      );
      let reads = 0;
      const reserve = async () => reserveAfter && reads++ > 0;

      await startWaitingPr(deps(start, reserve), ended);

      expect(posted).toHaveLength(2);
      for (const p of posted) expect(p).toMatchObject({ conclusion: "failure" });
    },
  );
});
