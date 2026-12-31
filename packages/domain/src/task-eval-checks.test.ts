import {
  CommitCheck,
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  type Run,
} from "@andy/contracts";
import { taskEvalRun } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { NO_SLOT_STOP, endedCheck, evalRunsLink } from "./task-eval-checks";
import { TASK_EVAL_CASES_DIR } from "./task-eval-case-files";
import { reportOnly, reportingOnly } from "./task-eval-report-only";
import { forPr } from "./task-eval-prs";
import { TaskEvalService } from "./task-evals";
import { WorkflowExecutor, buildOutput } from "./test-executor";

/** AI-885: the `task-evals` check a platform PR's eval run posts on its head. */

const PLATFORM = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const ANDY = "user:andy" as const;
const LINK = "https://ai.example.com/settings/models";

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

const task = async (runId: string) => (await runStore.get(runId))!;
/** Ends a case's task; `passed` false fails its hidden-test checks. */
const report = async (run: Run, passed = true) =>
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
      checks: { passed, failedCheck: passed ? null : "test", problem: null },
      criteria: [{ met: true, why: "The diff adds the cost line." }],
      problem: null,
    },
  } as never);

/** A person's PR by default; an `agent/` head ref is an agent's (AI-945). */
const pr = (number: number, head: string, headRef = `andy/pr-${number}`) => ({
  number,
  state: "open" as const,
  draft: false,
  fromFork: false,
  intoDefaultBranch: true,
  headSha: head,
  headRef,
});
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
let tracker: InMemoryWorkTracker;
let aiId = "";
/** AI-1154: cases run at once; one slot makes the second wait, as a reserve mid-run needs. */
const oneAtATime = () => tracker.updateProject(aiId, { runsAtOnce: 1 });
const checks = () => host.postedChecks.map((p) => ({ sha: p.sha, ...p.check }));
const later = () => (now = new Date(now.getTime() + 60_000));

/** A main run of every case, finished: the baseline a PR run compares with. */
async function mainRun(passed = true) {
  const run = await evals.start(ANDY, { cases: [] });
  later();
  for (const c of run.cases) {
    const current = (await store.get(run.id))!.cases.find((x) => x.caseId === c.caseId)!;
    await report(await task(current.runId!), passed);
  }
  return run;
}

/** Starts PR #7's run on head `b` (`headRef`: its branch) and ends each case with `passed`. */
async function prRun(passed: (i: number) => boolean, headRef?: string) {
  const p = pr(7, sha("b"), headRef);
  hostPr(p, ["platform/procedures/build.md"]);
  expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/^started/);
  const [run] = await evals.list(ANDY);
  later();
  for (let i = 0; i < run!.cases.length; i++) {
    const current = (await store.get(run!.id))!.cases[i]!;
    await report(await task(current.runId!), passed(i));
  }
  return (await store.get(run!.id))!;
}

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
    "https://ai.example.com/",
  );
  runs.setTaskEvals(evals);
  const ai = await tracker.createProject({ name: "AI", key: "AI", repos: [PLATFORM.fullName] });
  aiId = ai.id;
  await tracker.updateProject(ai.id, { buildEnabled: true, runsAtOnce: 2 });
  for (const id of ["a-build", "b-build"]) {
    host.files.set(`${TASK_EVAL_CASES_DIR}/${id}.json`, JSON.stringify(buildCase(id)));
  }
});

describe("endedCheck (AI-1450)", () => {
  it("GivenACaseThatNeverStarted_WhenTheRunEnds_ThenTheScoreLineLeavesItOutAndSaysSo", () => {
    const [waiting] = taskEvalRun().cases;
    const run = taskEvalRun({
      status: "finished",
      cases: [
        { ...waiting!, state: "passed", runId: "r1" },
        { ...waiting!, caseId: "other", state: "failed" },
      ],
      verdict: {
        state: "no_baseline",
        passRate: 100,
        costPerCompletedUsd: 1,
        baselineRunId: null,
        baselinePassRate: null,
        baselineCostPerCompletedUsd: null,
        reasons: [],
      },
    });

    expect(endedCheck(run, null, false).summary).toContain(
      "Pass rate: 100% (1 of 1 cases). 1 never started.",
    );
  });

  it("GivenARunThatFoundNoFreeSlot_WhenItEnds_ThenTheCheckSaysSoAndNotTheQuotaReserve", () => {
    const [waiting] = taskEvalRun().cases;
    const run = taskEvalRun({
      status: "stopped",
      stopReason: NO_SLOT_STOP,
      cases: [{ ...waiting!, state: "skipped", reason: NO_SLOT_STOP }],
    });

    const check = endedCheck(run, null, true);

    expect(check).toMatchObject({
      title: "Cases skipped: no free agent task slot",
      conclusion: "failure",
    });
    expect(check.summary).toContain(NO_SLOT_STOP);
    expect(check.summary).not.toContain("quota");
  });
});

describe("the task-evals check on a platform PR (AI-885)", () => {
  it("GivenAHarnessPr_WhenItsRunStarts_ThenTheCheckOnItsHeadIsInProgressWithALink", async () => {
    const p = pr(7, sha("b"));
    hostPr(p, ["platform/procedures/build.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, p);

    expect(checks()).toEqual([
      expect.objectContaining({
        sha: sha("b"),
        name: "task-evals",
        status: "in_progress",
        conclusion: null,
        detailsUrl: LINK,
      }),
    ]);
  });

  it("GivenABaselineAndAPassingRun_WhenTheRunEnds_ThenTheCheckSucceedsWithTheScoreAndLink", async () => {
    await mainRun();
    host.postedChecks.length = 0;
    const run = await prRun(() => true);

    const last = checks().at(-1)!;
    expect(last).toMatchObject({
      sha: sha("b"),
      status: "completed",
      conclusion: "success",
      title: "Passed: 100% of cases",
      detailsUrl: LINK,
    });
    expect(last.summary).toContain("Pass rate: 100% (2 of 2 cases).");
    expect(last.summary).toMatch(/Cost per passed case: \$[\d.]+ at API prices\./);
    expect(last.summary).toContain(`Compared with: main run ${run.verdict!.baselineRunId}`);
    expect(last.summary).toContain(`[${run.id}](${LINK})`);
  });

  it("GivenABaselineAndAWorseRun_WhenTheRunEnds_ThenTheCheckFailsWithTheReason", async () => {
    await mainRun();
    await prRun((i) => i === 0);

    const last = checks().at(-1)!;
    expect(last).toMatchObject({ conclusion: "failure", title: "Score dropped" });
    expect(last.summary).toContain("Pass rate fell 50 points, from 100% to 50%.");
  });

  it("GivenNoMainBaseline_WhenThePrRunEnds_ThenTheCheckIsNeutral (AI-1142)", async () => {
    await prRun(() => true);

    const last = checks().at(-1)!;
    expect(last).toMatchObject({ conclusion: "neutral", title: "No main run to compare with" });
    expect(last.summary).toContain("Start a main run from Settings");
  });

  it("GivenNoMainBaselineAndNoCasePassed_WhenThePrRunEnds_ThenTheCheckFails (AI-1142)", async () => {
    await prRun(() => false);

    const last = checks().at(-1)!;
    expect(last).toMatchObject({ conclusion: "failure", title: "No case passed" });
    expect(last.summary).toContain("Compared with: no main run.");
  });

  it.each([
    ["an agent's", "agent/AI-1/x", "failure", "An agent wrote this PR"],
    ["a person's", "andy/pr-7", "neutral", "A person wrote this PR"],
  ])(
    "GivenTheQuotaReserveMidRunOn %s PR_WhenTheRunStops_ThenTheCheckIs %s naming the skipped cases (AI-945)",
    async (_who, headRef, conclusion, note) => {
      await oneAtATime();
      const p = pr(7, sha("b"), headRef);
      hostPr(p, ["platform/procedures/build.md"]);
      await evals.pullRequestUpdated(PLATFORM.fullName, p);
      const [run] = await evals.list(ANDY);
      await atReserve();
      later();
      await report(await task(run!.cases[0]!.runId!));

      expect((await store.get(run!.id))!.status).toBe("stopped");
      const last = checks().at(-1)!;
      expect(last).toMatchObject({
        sha: sha("b"),
        conclusion,
        title: "Cases skipped at the quota reserve",
      });
      expect(last.summary).toContain("1 of 2 cases were skipped");
      expect(last.summary).toContain(note);
    },
  );

  it("GivenAPrRunWhosePrCantBeRead_WhenItStopsAtTheReserve_ThenTheCheckFails (AI-945)", async () => {
    await oneAtATime();
    const p = pr(7, sha("b"));
    hostPr(p, ["platform/procedures/build.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, p);
    const [run] = await evals.list(ANDY);
    host.pullRequests.delete(7);
    await atReserve();
    later();
    await report(await task(run!.cases[0]!.runId!));

    expect(checks().at(-1)).toMatchObject({ conclusion: "failure" });
  });

  it.each([
    ["an agent's", "agent/AI-1/x", "failure"],
    ["a session's", "claude/project-thread-x", "failure"],
    ["a ticket-key branch's", "AI-1/pr-7", "failure"],
    ["an Improve run's (AI-1120)", "improve/run-1", "failure"],
    ["a person's", "andy/tweak", "neutral"],
  ])(
    "GivenTheReserve_WhenA %s harness PR is updated_ThenTheCheckIsSkippedAs %s (AI-945)",
    async (_who, headRef, conclusion) => {
      await atReserve();
      const p = pr(7, sha("b"), headRef);
      hostPr(p, ["platform/procedures/build.md"]);

      expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toBe(
        "no run: the subscription is at its 80% quota reserve",
      );
      expect(checks()).toEqual([
        expect.objectContaining({
          sha: sha("b"),
          status: "completed",
          conclusion,
          title: "Eval run skipped",
          detailsUrl: LINK,
        }),
      ]);
      expect(checks()[0]!.summary).toContain("80% quota reserve");
    },
  );

  it("GivenARunInFlight_WhenAnotherHarnessPrIsUpdated_ThenItsCheckShowsItWaiting (AI-945)", async () => {
    const first = pr(7, sha("b"));
    hostPr(first, ["platform/procedures/build.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, first);
    const [run] = await evals.list(ANDY);
    const second = pr(8, sha("c"));
    hostPr(second, ["platform/procedures/fix.md"]);

    expect(await evals.pullRequestUpdated(PLATFORM.fullName, second)).toBe(`waiting on ${run!.id}`);
    expect(checks().at(-1)).toMatchObject({
      sha: sha("c"),
      status: "in_progress",
      conclusion: null,
      title: "Waiting for another eval run",
    });
  });

  it("GivenWaitingPrs_WhenTheRunEndsAtTheReserve_ThenEachWaitingHeadGetsASkippedCheck (AI-945)", async () => {
    await oneAtATime();
    const first = pr(7, sha("b"));
    hostPr(first, ["platform/procedures/build.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, first);
    const [run] = await evals.list(ANDY);
    const agent = pr(8, sha("c"), "agent/AI-2/y");
    hostPr(agent, ["platform/procedures/fix.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, agent);
    await atReserve();
    later();
    await report(await task(run!.cases[0]!.runId!));

    expect(
      checks()
        .filter((c) => c.sha === sha("c"))
        .at(-1),
    ).toMatchObject({
      status: "completed",
      conclusion: "failure",
      title: "Eval run skipped",
    });
  });

  it("GivenAPrChangingNoHarnessPath_WhenUpdated_ThenTheCheckSucceedsAsNoEvalRunNeeded", async () => {
    const p = pr(9, sha("c"));
    hostPr(p, ["apps/api/src/main.ts"]);

    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toBe(
      "no run: no file an eval run reads from the PR changed",
    );
    expect(checks()).toEqual([
      expect.objectContaining({
        sha: sha("c"),
        status: "completed",
        conclusion: "success",
        title: "No eval run needed",
      }),
    ]);
  });

  it("GivenANonHarnessPrHead_WhenItsEventArrivesTwice_ThenOneCheckIsPosted", async () => {
    const p = pr(9, sha("c"));
    hostPr(p, ["apps/api/src/main.ts"]);

    await evals.pullRequestUpdated(PLATFORM.fullName, p);
    await evals.pullRequestUpdated(PLATFORM.fullName, p);
    expect(checks()).toHaveLength(1);

    const pushed = pr(9, sha("d"));
    hostPr(pushed, ["apps/api/src/main.ts"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, pushed);
    expect(checks().map((c) => c.sha)).toEqual([sha("c"), sha("d")]);
  });

  it("GivenAMainRun_WhenItStartsAndEnds_ThenNoCheckIsPosted", async () => {
    await mainRun();
    expect(checks()).toEqual([]);
  });

  it("GivenTheHostRefusesTheCheck_WhenARunStarts_ThenTheRunStillStartsAndAWarningIsLogged", async () => {
    vi.spyOn(host, "postCheck").mockRejectedValue(new Error("403 Resource not accessible"));
    const p = pr(7, sha("b"));
    hostPr(p, ["platform/procedures/build.md"]);

    expect(await evals.pullRequestUpdated(PLATFORM.fullName, p)).toMatch(/^started/);
    const logged = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
    expect(logged.some((l) => l.includes("task-evals check not posted"))).toBe(true);
  });
});

describe("the task-evals check text (AI-885)", () => {
  it("GivenAnHttpOrMissingOrigin_WhenLinked_ThenNoLink", () => {
    expect(evalRunsLink(null)).toBeNull();
    expect(evalRunsLink("http://localhost")).toBeNull();
    expect(evalRunsLink("https://ai.example.com")).toBe(LINK);
  });

  it("GivenAPrRunThatReadNoneOfItsChange_WhenItEnds_ThenTheCheckSaysItMeasuredMain", () => {
    const run = taskEvalRun({ status: "finished", pullRequest: 7, testsChange: false });
    const check = endedCheck(run, null, false);
    expect(CommitCheck.safeParse(check).success).toBe(true);
    expect(check.summary).toContain("measured main's agent tool");
    expect(check.summary).toContain(`Run: ${run.id}.`);
  });
});

describe("which PRs the task-evals check holds (AI-1120)", () => {
  const failed = endedCheck(taskEvalRun({ status: "stopped", pullRequest: 7 }), null, true);

  it("GivenAPrThatCantBeRead_WhenItsCheckIsPosted_ThenReportOnlyStillLetsItMerge", () => {
    expect(failed.conclusion).toBe("failure");
    expect(reportOnly(forPr(null, failed))).toMatchObject({ conclusion: "neutral" });
    expect(reportOnly(forPr("andy/tweak", failed))).toMatchObject({ conclusion: "neutral" });
  });

  it("GivenAnImprovePr_WhenItsCheckIsPosted_ThenItHolds", () => {
    expect(reportOnly(forPr("improve/run-1", failed))).toMatchObject({ conclusion: "failure" });
  });
});

describe("the task-evals check when evals don't hold PRs (AI-1146)", () => {
  beforeEach(() => {
    evals = new TaskEvalService(
      store,
      runs,
      tracker,
      reportingOnly(host, false),
      quota,
      PLATFORM.fullName,
      clock,
      () => `e${++ids}`,
      runStore,
      "https://ai.example.com/",
    );
    runs.setTaskEvals(evals);
  });

  it("GivenAHarnessPrWithNoBaseline_WhenItsRunStartsAndFails_ThenEveryCheckIsCompletedAndNoneFails", async () => {
    await prRun(() => false);

    const posted = checks();
    expect(posted.length).toBeGreaterThanOrEqual(2);
    expect(posted.every((c) => c.status === "completed" && c.conclusion !== "failure")).toBe(true);
    expect(posted[0]).toMatchObject({
      conclusion: "neutral",
      title: "Eval run in progress (not holding this PR)",
    });
    expect(posted.at(-1)!.summary).toContain("Pass rate: 0%");
  });

  it("GivenAnImprovePr_WhenItsRunGoesAndFails_ThenTheCheckStaysPendingThenFails (AI-1120)", async () => {
    await prRun(() => false, "improve/run-1");

    const posted = checks();
    expect(posted[0]).toMatchObject({
      status: "in_progress",
      conclusion: null,
      title: "Eval run in progress",
    });
    expect(posted.at(-1)).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(posted.every((c) => !c.title.includes("not holding"))).toBe(true);
  });

  it("GivenAnImprovePr_WhenItsRunPasses_ThenTheCheckPasses (AI-1120)", async () => {
    await mainRun();
    await prRun(() => true, "improve/run-1");
    expect(checks().at(-1)).toMatchObject({ status: "completed", conclusion: "success" });
  });

  it("GivenAnImprovePrAtTheReserve_WhenUpdated_ThenItsSkipFailsAndHoldsIt (AI-1120)", async () => {
    await atReserve();
    const p = pr(7, sha("b"), "improve/run-1");
    hostPr(p, ["platform/procedures/build.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, p);
    expect(checks()).toEqual([
      expect.objectContaining({ conclusion: "failure", title: "Eval run skipped" }),
    ]);
  });

  it("GivenARunInFlight_WhenAnImprovePrIsUpdated_ThenItsWaitingCheckStaysPending (AI-1120)", async () => {
    const first = pr(7, sha("b"));
    hostPr(first, ["platform/procedures/build.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, first);
    const second = pr(8, sha("c"), "improve/run-1");
    hostPr(second, ["platform/procedures/fix.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, second);
    expect(checks().at(-1)).toMatchObject({
      sha: sha("c"),
      status: "in_progress",
      title: "Waiting for another eval run",
    });
  });

  it("GivenAnImprovePrChangingNoHarnessFile_WhenUpdated_ThenTheCheckPassesWithNoRun (AI-1120)", async () => {
    const p = pr(7, sha("b"), "improve/run-1");
    hostPr(p, ["docs/features/task-evals.md"]);
    await evals.pullRequestUpdated(PLATFORM.fullName, p);
    expect(checks()).toEqual([
      expect.objectContaining({ conclusion: "success", title: "No eval run needed" }),
    ]);
  });
});
