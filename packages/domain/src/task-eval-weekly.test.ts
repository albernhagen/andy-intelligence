import {
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRunStore,
  InMemoryTaskEvalStore,
  InMemoryWorkTracker,
  type CommitRange,
  type Run,
  type TaskEvalRun,
} from "@andy/contracts";
import { taskEvalRun } from "@andy/contracts/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RunService } from "./runs";
import { TASK_EVAL_CASES_DIR } from "./task-eval-case-files";
import {
  EVAL_REGRESSED_PREFIX,
  WEEKLY_EVAL_TRIGGER,
  affectsAgents,
  evalRegressionTicket,
  unchangedSince,
  weeklyRegressionFiler,
  worseCases,
} from "./task-eval-weekly";
import { TaskEvalService, lastMainRunOf, mainBaselineOf, routeKeyOf } from "./task-evals";
import { WorkflowExecutor, buildOutput } from "./test-executor";
import { TicketService } from "./tickets";

const REPO = "albernhagen/andy-intelligence";
const PLATFORM = {
  fullName: REPO,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${REPO}`,
};
const sha = (c: string) => c.repeat(40);
const TIP = InMemoryCodeHost.DEFAULT_TIP;
const GOOD_GRADE = {
  checks: { passed: true, failedCheck: null, problem: null },
  criteria: [{ met: true, why: "Done." }],
  problem: null,
};
const BAD_GRADE = {
  ...GOOD_GRADE,
  checks: { passed: false, failedCheck: "pnpm run --if-present test", problem: null },
};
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
const range = (files: string[], over: Partial<CommitRange> = {}): CommitRange => ({
  status: "ahead",
  commits: { items: [{ sha: sha("e"), title: "A change (#9)" }], complete: true },
  files: { items: files, complete: true },
  ...over,
});
const finishedMain = (id: string, over: Partial<TaskEvalRun> = {}): TaskEvalRun =>
  taskEvalRun({
    id,
    status: "finished",
    harnessSha: sha("c"),
    endedAt: "2026-12-01T02:00:00.000Z",
    cases: taskEvalRun().cases.map((c) => ({ ...c, state: "passed" })),
    ...over,
  });

describe("affectsAgents (AI-1163)", () => {
  it("GivenAgentAndOtherPaths_WhenChecked_ThenOnlyAgentPathsCount", () => {
    for (const p of [
      "platform/procedures/build.md",
      "platform/executor/profile.json",
      "platform/evals/tasks/a.json",
      "AGENTS.md",
      "infra/AGENTS.md",
      "packages/domain/src/prompts.ts",
    ]) {
      expect(affectsAgents(p)).toBe(true);
    }
    for (const p of ["apps/web/src/App.tsx", "docs/features/task-evals.md", "README.md"]) {
      expect(affectsAgents(p)).toBe(false);
    }
  });
});

describe("unchangedSince (AI-1163)", () => {
  const last = { id: "e1", harnessSha: sha("c") };
  const host = (r: CommitRange | null) => ({ listCommitsBetween: vi.fn(async () => r) });

  it("GivenTheSameTip_WhenChecked_ThenSkippedWithNoNewCommit", async () => {
    expect(await unchangedSince(host(null), REPO, last, sha("c"))).toMatch(/no new commit/);
  });

  it("GivenOnlyDocsChanged_WhenChecked_ThenSkippedNamingTheCommitCount", async () => {
    expect(await unchangedSince(host(range(["docs/a.md"])), REPO, last, TIP)).toMatch(
      /1 commit\(s\).*change nothing that reaches the agents/,
    );
  });

  it("GivenAnAgentPathOrAnyDoubt_WhenChecked_ThenItRuns", async () => {
    expect(await unchangedSince(host(range(["AGENTS.md"])), REPO, last, TIP)).toBeNull();
    const cut = range(["docs/a.md"], { files: { items: ["docs/a.md"], complete: false } });
    expect(await unchangedSince(host(cut), REPO, last, TIP)).toBeNull();
    const noFiles = range([]);
    delete noFiles.files;
    expect(await unchangedSince(host(noFiles), REPO, last, TIP)).toBeNull();
    expect(await unchangedSince(host(null), REPO, last, TIP)).toBeNull();
    expect(await unchangedSince(host(null), REPO, null, TIP)).toBeNull();
    expect(await unchangedSince(host(null), REPO, last, null)).toBeNull();
  });
});

describe("worseCases and evalRegressionTicket (AI-1163)", () => {
  it("GivenACaseThatPassedBefore_WhenItFails_ThenItIsListedWithItsReasonAndTheMergedCommits", () => {
    const before = finishedMain("base");
    const after = finishedMain("weekly-run", {
      harnessSha: TIP,
      cases: before.cases.map((c) => ({
        ...c,
        state: "failed",
        reason: "A check `failed`\nhere.",
      })),
      verdict: {
        state: "failed",
        passRate: 0,
        costPerCompletedUsd: null,
        baselineRunId: "base",
        baselinePassRate: 100,
        baselineCostPerCompletedUsd: null,
        reasons: ["Pass rate fell 100 points, from 100% to 0%."],
      },
    });
    expect(worseCases(after, before)).toEqual([
      { caseId: "build-ai-small", ticketKey: "AI-1", reason: "A check `failed`\nhere." },
    ]);
    const ticket = evalRegressionTicket(after, before, REPO, [
      { sha: sha("e"), title: "Change the sandbox [link](x)" },
    ]);
    expect(ticket.title.startsWith(EVAL_REGRESSED_PREFIX)).toBe(true);
    expect(ticket.body).toContain("Pass rate fell 100 points");
    expect(ticket.body).toContain("- build-ai-small (AI-1): A check failed here.");
    expect(ticket.body).toContain(`- ${sha("e").slice(0, 12)}: Change the sandbox link(x)`);
    expect(evalRegressionTicket(after, before, REPO, null).body).toContain(
      "The commits couldn't be listed",
    );
  });
});

describe("weekly baseline (AI-1163)", () => {
  it("GivenAWeeklyRunWithNoCasePassed_WhenJudged_ThenItIsNotMainsBaseline", () => {
    const failedAll = finishedMain("weekly-zero", {
      weekly: true,
      routeKey: "k",
      endedAt: "2026-12-08T02:00:00.000Z",
      cases: taskEvalRun().cases.map((c) => ({ ...c, state: "failed" })),
    });
    const passedOne = finishedMain("weekly-one", { weekly: true, routeKey: "k" });
    expect(mainBaselineOf("next", "k", [failedAll, passedOne])?.id).toBe("weekly-one");
    expect(lastMainRunOf([failedAll, passedOne])?.id).toBe("weekly-one");
  });
});

describe("TaskEvalService.startWeekly (AI-1163)", () => {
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

  const report = async (run: Run, grade: typeof BAD_GRADE) =>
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
      evalGrade: grade,
    } as never);

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-14T06:00:00.000Z");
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
      REPO,
      clock,
      () => `e${++ids}`,
      runStore,
    );
    runs.setTaskEvals(evals);
    ai = (await tracker.createProject({ name: "AI", key: "AI", repos: [REPO] })).id;
    await tracker.updateProject(ai, { buildEnabled: true, runsAtOnce: 2 });
    host.files.set(`${TASK_EVAL_CASES_DIR}/a-build.json`, JSON.stringify(buildCase("a-build")));
  });

  it("GivenNoWeeklyRunYet_WhenAsked_ThenOneStartsOnMainsTipMarkedWeekly", async () => {
    const outcome = await evals.startWeekly();
    expect(outcome.outcome).toBe("started");
    const [run] = await store.listRecent(5);
    expect(run).toMatchObject({
      weekly: true,
      trigger: WEEKLY_EVAL_TRIGGER,
      startedBy: "system",
      harnessSha: TIP,
      pullRequest: null,
      branch: null,
      status: "running",
    });
  });

  it("GivenAWeeklyRunUnderAWeekOld_WhenAsked_ThenNotDue; AWeekLater_ThenDue", async () => {
    await store.put(
      finishedMain("w0", { weekly: true, createdAt: "2026-12-08T06:00:00.000Z" }),
      null,
    );
    expect((await evals.startWeekly()).outcome).toBe("not_due");
    // A week less an hour later: the Monday job at the same time is due.
    now = new Date("2026-12-15T05:30:00.000Z");
    host.commitRanges.set(`${sha("c")}...${TIP}`, range(["AGENTS.md"]));
    expect((await evals.startWeekly()).outcome).toBe("started");
  });

  it("GivenAWeeklyRunThatLostItsStartToARivalRun_WhenAskedAgain_ThenTheWeeksRunStarts", async () => {
    // A PR run started at the same moment, so `begin` stopped the weekly run before any case
    // (or the quota reserve did): every case skipped, nothing measured.
    for (const [id, reason] of [
      ["w-rival", "Another eval run started at the same time, so this one stopped."],
      [
        "w-quota",
        "The subscription reached its quota reserve, so the cases not started were skipped.",
      ],
    ] as const) {
      const lost = taskEvalRun({ id, weekly: true, createdAt: "2026-12-14T05:30:00.000Z" });
      await store.put(
        {
          ...lost,
          status: "stopped",
          stopReason: reason,
          cases: lost.cases.map((c) => ({ ...c, state: "skipped", reason })),
        },
        null,
      );
    }
    // The next hourly check starts the week's run instead of calling it not due.
    expect((await evals.startWeekly()).outcome).toBe("started");
    // A weekly run that measured a case counts, even when it stopped part way.
    const started = (await store.listRecent(5)).find((r) => r.status === "running")!;
    await store.put(
      {
        ...started,
        status: "stopped",
        stopReason: "quota",
        cases: started.cases.map((c, i) => ({ ...c, state: i === 0 ? "passed" : "skipped" })),
      },
      started.updatedAt,
    );
    expect((await evals.startWeekly()).outcome).toBe("not_due");
  });

  it("GivenTheListFullOfThisWeeksRuns_WhenAsked_ThenNotDue", async () => {
    for (let i = 0; i < 20; i++) {
      await store.put(
        finishedMain(`r${i}`, { createdAt: new Date(now.getTime() - i * 60_000).toISOString() }),
        null,
      );
    }
    expect((await evals.startWeekly()).outcome).toBe("not_due");
  });

  it("GivenTheQuotaReserveOrARunInFlight_WhenAsked_ThenNothingStartsAndItRetriesLater", async () => {
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 85,
        resetsAt: "2026-12-16T00:00:00.000Z",
        source: "claude-code-rate-limit-event",
        takenAt: now.toISOString(),
        confidence: "high",
      },
    ]);
    expect(await evals.startWeekly()).toEqual({
      outcome: "retry_later",
      reason: expect.stringMatching(/quota reserve/),
    });
    expect(await store.listRecent(5)).toEqual([]);
    await quota.save([
      {
        provider: "claude-sub",
        window: "weekly",
        usedPct: 10,
        resetsAt: "2026-12-16T00:00:00.000Z",
        source: "claude-code-rate-limit-event",
        takenAt: now.toISOString(),
        confidence: "high",
      },
    ]);
    const at = now.toISOString();
    const cases = taskEvalRun().cases.map((c) => ({ ...c, state: "running" as const }));
    await store.put(taskEvalRun({ id: "busy", cases, createdAt: at, updatedAt: at }), null);
    expect((await evals.startWeekly()).outcome).toBe("retry_later");
  });

  it("GivenMainUnchangedForAgentsSinceItsLastRun_WhenAsked_ThenTheWeekIsRecordedAsSkippedWithWhy", async () => {
    await store.put(finishedMain("m1"), null);
    host.commitRanges.set(`${sha("c")}...${TIP}`, range(["apps/web/src/App.tsx"]));

    const outcome = await evals.startWeekly();

    expect(outcome.outcome).toBe("skipped");
    const skipped = (await store.listRecent(5)).find((r) => r.weekly)!;
    expect(skipped).toMatchObject({ status: "stopped", weekly: true, harnessSha: TIP });
    expect(skipped.stopReason).toMatch(/^Weekly run skipped: .*change nothing that reaches/);
    expect(skipped.cases.every((c) => c.state === "skipped")).toBe(true);
    // The skipped week counts as that week's run.
    expect((await evals.startWeekly()).outcome).toBe("not_due");
  });

  it("GivenAWeeklyRunScoringWorse_WhenItEnds_ThenAFlaggedTicketIsFiledInReady", async () => {
    const tickets = new TicketService(tracker);
    const filedHook = vi.fn(async (_projectId: string) => undefined);
    const filer = vi.fn(
      weeklyRegressionFiler({
        tracker,
        tickets: () => tickets,
        host,
        repo: REPO,
        projectId: ai,
        now: clock,
        filed: filedHook,
      }),
    );
    evals.setRegressionFiler(filer);
    await evals.startWeekly();
    const started = (await store.listRecent(5))[0]!;
    // Main's run before, on the same routes, with every case passed.
    await store.put(
      finishedMain("base", {
        routeKey: routeKeyOf(started.cases),
        harnessSha: sha("c"),
        cases: started.cases.map((c) => ({ ...c, state: "passed", costUsd: 0 })),
        verdict: {
          state: "no_baseline",
          passRate: 100,
          costPerCompletedUsd: null,
          baselineRunId: null,
          baselinePassRate: null,
          baselineCostPerCompletedUsd: null,
          reasons: [],
        },
        createdAt: "2026-12-01T01:00:00.000Z",
      }),
      null,
    );
    host.commitRanges.set(`${sha("c")}...${TIP}`, range(["AGENTS.md"]));

    await report((await runStore.get(started.cases[0]!.runId!))!, BAD_GRADE);

    const ended = (await store.get(started.id))!;
    expect(ended.verdict?.state).toBe("failed");
    expect(filer).toHaveBeenCalledOnce();
    const filed = (await tracker.listTickets(ai)).find((t) =>
      t.title.startsWith(EVAL_REGRESSED_PREFIX),
    )!;
    expect(filed).toMatchObject({
      stage: "ready",
      needsAttention: true,
      needsYouReason: { kind: "system", cause: "eval_regressed" },
    });
    expect(filed.body).toContain("a-build (AI-424)");
    // AI-1181: Autopilot's pass is woken once the ticket is in Ready.
    expect(filedHook).toHaveBeenCalledWith(ai);
    expect(filed.body).toContain("A change (#9)");
    // A weekly run with no case passed never becomes the score PR runs compare with.
    expect(mainBaselineOf("next", ended.routeKey!, [ended])).toBeNull();
  });
});
