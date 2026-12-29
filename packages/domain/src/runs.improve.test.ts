import {
  DEFAULT_ROUTING,
  InMemoryCodeHost,
  InMemoryImproveRunStore,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type NewRun,
  type Project,
  type Route,
  type RoutingConfigInput,
  type RunExecutor,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IMPROVE_RUN, ImproveService } from "./improve-weekly";
import { RunService } from "./runs";
import { WorkflowExecutor } from "./test-executor";

/** AI-1117: `RunService.requestImprove` and the report hook for the weekly Improve task. */

const REPO = {
  fullName: "albernhagen/trail-log",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/trail-log",
};
const SUB: Route = { harness: "claude-code", provider: "claude-sub", model: "opus" };
const API: Route = { harness: "claude-code", provider: "claude-api", model: "opus" };
const WEEK = "2026-12-07";
let now = new Date("2026-12-09T12:00:00.000Z");

const fix = (n: number) => ({
  source: "failure_causes",
  key: `timeout-${n}`,
  title: `Fix ${n}`,
  evidence: "4 build tasks timed out",
  change: "adds a check",
  expectedSignal: "fewer timeout failures",
  scope: "project",
  paths: ["src/check.ts"],
});
const report = (status: "succeeded" | "failed", output: unknown, summary = "done") => ({
  status,
  summary,
  output,
  tokensIn: 1,
  tokensOut: 1,
  costUsd: null,
});

describe("the weekly Improve task's runs (AI-1117)", () => {
  let tracker: InMemoryWorkTracker;
  let runs: InMemoryRunStore;
  let routing: InMemoryRoutingConfigStore;
  let executor: WorkflowExecutor;
  let store: InMemoryImproveRunStore;
  let service: RunService;
  let improve: ImproveService;
  let project: Project;

  const other = (projectId: string, step: NewRun["step"] = "architecture-review") =>
    runs.create({ projectId, ticketId: null, step, route: SUB, tier: "strong" });
  const callerOf = async (runId: string): Promise<RunExecutor> =>
    (await runs.get(runId))!.executor!;
  const land = async (runId: string, r: ReturnType<typeof report>) => {
    await service.context(runId, await callerOf(runId));
    await service.report(runId, await callerOf(runId), r);
    return (await runs.get(runId))!;
  };
  const improveRuns = async () =>
    (await runs.listActive(project.id)).filter((r) => r.step === "improve");

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = new Date("2026-12-09T12:00:00.000Z");
    tracker = new InMemoryWorkTracker(() => now);
    runs = new InMemoryRunStore(() => now);
    routing = new InMemoryRoutingConfigStore(() => now);
    executor = new WorkflowExecutor(new InMemoryCodeHost([REPO]));
    store = new InMemoryImproveRunStore();
    project = await tracker.createProject({
      name: "Trail log",
      key: "TRL",
      repos: [REPO.fullName],
    });
    project = await tracker.updateProject(project.id, { runsAtOnce: 2 });
    service = new RunService(tracker, runs, executor, () => now, null, null, null, routing);
    improve = new ImproveService({
      tracker,
      store,
      runs,
      reviews: null,
      start: (projectId, prompt) => service.requestImprove(projectId, prompt),
      now: () => now,
      platformRepo: "albernhagen/andy-intelligence",
    });
    service.setImprove(improve);
  });

  it("GivenAFreeSlot_WhenThePassRuns_ThenOneReadOnlyImproveTaskStartsOnTheSubscription", async () => {
    const [result] = await improve.pass();

    expect(result).toMatchObject({ outcome: "started" });
    const [run] = await improveRuns();
    expect(run).toMatchObject({
      id: result!.runId,
      ticketId: null,
      maxTurns: IMPROVE_RUN.maxTurns,
      route: { provider: "claude-sub" },
    });
    expect(await store.get(project.id, WEEK)).toMatchObject({ outcome: "started", runId: run!.id });
  });

  it("GivenAnApiKeyRoute_WhenTheTaskIsRequested_ThenItIsRefusedAndNoRunIsCreated", async () => {
    const { providers, tiers, groups, sizeTiers } = structuredClone(DEFAULT_ROUTING);
    providers["claude-api"].enabled = true;
    const onApi = Object.fromEntries(Object.keys(tiers).map((k) => [k, [API]])) as typeof tiers;
    const config: RoutingConfigInput = {
      scope: "global",
      projectId: null,
      providers,
      tiers: onApi,
      groups,
      sizeTiers,
    };
    await routing.put(config, null);

    await expect(service.requestImprove(project.id, "p")).rejects.toMatchObject({
      code: "not_acceptable",
    });
    expect(await runs.listActive(project.id)).toEqual([]);
  });

  it("GivenTheDialIsFull_WhenTheTaskIsRequested_ThenItIsRefusedWithRunLimit", async () => {
    await other(project.id);
    await other(project.id);

    await expect(service.requestImprove(project.id, "p")).rejects.toMatchObject({
      code: "run_limit",
      message: expect.stringContaining("agent-tasks-at-once dial"),
    });
    expect(await improveRuns()).toEqual([]);
  });

  it("GivenTheGlobalCapIsReached_WhenTheTaskIsRequested_ThenItIsRefusedWithRunLimit", async () => {
    const elsewhere = await tracker.createProject({ name: "Other", key: "OTH", repos: [] });
    const cap = await service.globalCapFor(project.id);
    for (let i = 0; i < cap; i++) await other(elsewhere.id);

    await expect(service.requestImprove(project.id, "p")).rejects.toMatchObject({
      code: "run_limit",
      message: expect.stringContaining("across all projects"),
    });
    expect(await improveRuns()).toEqual([]);
  });

  it("GivenAnImproveTaskInFlight_WhenAnotherIsRequested_ThenItIsRefused", async () => {
    await service.requestImprove(project.id, "p");

    await expect(service.requestImprove(project.id, "p")).rejects.toMatchObject({
      code: "run_limit",
      message: expect.stringContaining("in flight"),
    });
    expect(await improveRuns()).toHaveLength(1);
  });

  it("GivenAPausedProject_WhenTheTaskIsRequested_ThenItIsRefused", async () => {
    await tracker.updateProject(project.id, { paused: true });
    await expect(service.requestImprove(project.id, "p")).rejects.toMatchObject({
      code: "paused",
    });
    expect(await runs.listActive(project.id)).toEqual([]);
  });

  it("GivenARepoLessProject_WhenTheTaskIsRequested_ThenItIsRefused", async () => {
    const bare = await tracker.createProject({ name: "Bare", key: "BAR", repos: [] });
    await expect(service.requestImprove(bare.id, "p")).rejects.toMatchObject({
      code: "invalid_repo",
    });
    expect(await runs.listActive(bare.id)).toEqual([]);
  });

  it("GivenAnUnknownProject_WhenTheTaskIsRequested_ThenItIsNotFound", async () => {
    await expect(service.requestImprove("nope", "p")).rejects.toThrow();
  });

  it("GivenNoImproveServiceWired_WhenTheTaskIsRequested_ThenNothingRuns", async () => {
    service.setImprove(null);
    await expect(service.requestImprove(project.id, "p")).rejects.toMatchObject({
      code: "executor_unavailable",
    });
  });

  it("GivenARivalStartedAtTheSameTime_WhenTheTaskIsRequested_ThenItsOwnRunEndsCancelled", async () => {
    const create = runs.create.bind(runs);
    const created: string[] = [];
    vi.spyOn(runs, "create").mockImplementation(async (input) => {
      const at = now;
      now = new Date(at.getTime() - 1000);
      await create(input); // the rival, a moment older
      now = at;
      const own = await create(input);
      created.push(own.id);
      return own;
    });

    await expect(service.requestImprove(project.id, "p")).rejects.toMatchObject({
      code: "run_limit",
    });
    // AI-1365: a duplicate start is no failed task.
    expect((await runs.get(created[0]!))?.status).toBe("cancelled");
    expect(await improveRuns()).toHaveLength(1);
  });

  it("GivenTheExecutorRefusesTheStart_WhenTheTaskIsRequested_ThenTheErrorIsThrown", async () => {
    vi.spyOn(executor, "start").mockRejectedValue(new Error("dispatch failed"));
    await expect(service.requestImprove(project.id, "p")).rejects.toThrow();
    expect(await improveRuns()).toEqual([]);
  });

  it("GivenAValidResult_WhenReported_ThenTheRunSucceedsAndTheWeekIsRecorded", async () => {
    const [result] = await improve.pass();

    const run = await land(result!.runId!, report("succeeded", { fixes: [fix(1)] }));

    expect(run.status).toBe("succeeded");
    expect(run.summary).toContain("Improve: 1 fix(es) proposed, 0 PR(s) opened.");
    expect(await store.get(project.id, WEEK)).toMatchObject({ outcome: "recorded" });
  });

  it("GivenTheExecutorOpenedPrs_WhenReported_ThenEachIsRecordedOnItsFix", async () => {
    const [result] = await improve.pass();
    const platformFix = { ...fix(2), scope: "platform" };

    const run = await land(result!.runId!, {
      ...report("succeeded", { fixes: [fix(1), platformFix, fix(3)] }),
      improvePullRequests: [
        { fix: 1, number: 11 },
        { fix: 2, number: 12 },
        { fix: 3, number: 13 },
      ],
    } as ReturnType<typeof report>);

    expect(run.summary).toContain("3 fix(es) proposed, 2 PR(s) opened.");
    const week = await store.get(project.id, WEEK);
    expect(week?.problems.map((p) => p.pullRequest)).toEqual([
      { repo: REPO.fullName, number: 11 },
      // A platform fix goes to the platform's repo, which this project's run can't publish to.
      null,
      { repo: REPO.fullName, number: 13 },
    ]);
  });

  it("GivenARunningImproveTask_WhenItsPushGrantIsClaimed_ThenItGetsOneOnly", async () => {
    const [result] = await improve.pass();
    const runId = result!.runId!;
    await service.context(runId, await callerOf(runId));

    const granted = await service.claimPushGrant(runId, await callerOf(runId));

    expect(granted.pushGrantedAt).not.toBeNull();
    await expect(service.claimPushGrant(runId, await callerOf(runId))).rejects.toMatchObject({
      code: "forbidden",
    });
  });

  it("GivenMoreThanThreeFixes_WhenReported_ThenTheRunAndTheWeekFail", async () => {
    const [result] = await improve.pass();

    const run = await land(
      result!.runId!,
      report("succeeded", { fixes: [fix(1), fix(2), fix(3), fix(4)] }),
    );

    expect(run.status).toBe("failed");
    expect(await store.get(project.id, WEEK)).toMatchObject({ outcome: "failed", problems: [] });
  });

  it("GivenTheTaskFailed_WhenReported_ThenTheWeekIsRecordedAsFailed", async () => {
    const [result] = await improve.pass();

    await land(result!.runId!, report("failed", null, "ran out of turns"));

    expect(await store.get(project.id, WEEK)).toMatchObject({ outcome: "failed" });
  });

  it("GivenTheImproveServiceUnwiredAfterStart_WhenASuccessIsReported_ThenTheRunFails", async () => {
    const [result] = await improve.pass();
    service.setImprove(null);

    const run = await land(result!.runId!, report("succeeded", { fixes: [] }));

    expect(run.status).toBe("failed");
    expect(run.error).toContain("aren't wired");
  });
});
