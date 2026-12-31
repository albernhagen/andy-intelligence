import {
  DEFAULT_ROUTING,
  InMemoryCodeHost,
  InMemoryQuotaStore,
  InMemoryRoutingConfigStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CiFixRuns } from "./ci-fix-runs";
import { RunService } from "./runs";
import { SyncRuns } from "./sync-runs";
import { WorkflowExecutor, buildOutput } from "./test-executor";

/** AI-1497: update-from-main and fix tasks stop at the project's own quota levels, not at 80%. */

const REPO = {
  fullName: "albernhagen/andy-intelligence",
  defaultBranch: "main",
  private: false,
  url: "https://github.com/albernhagen/andy-intelligence",
};
const sha = (c: string) => c.repeat(40);
const now = new Date("2026-12-31T12:00:00.000Z");
const clock = () => now;

let tracker: InMemoryWorkTracker;
let store: InMemoryRunStore;
let host: InMemoryCodeHost;
let quota: InMemoryQuotaStore;
let routing: InMemoryRoutingConfigStore;
let runs: RunService;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  tracker = new InMemoryWorkTracker(clock);
  store = new InMemoryRunStore(clock);
  host = new InMemoryCodeHost([REPO], clock);
  host.requiredChecks = [{ name: "ci", sourceId: null }];
  quota = new InMemoryQuotaStore();
  routing = new InMemoryRoutingConfigStore(clock);
  const executor = new WorkflowExecutor(host);
  runs = new RunService(tracker, store, executor, clock, null, null, null, routing);
  runs.setQuota(quota);
});

/** Saves claude-sub's levels in a project's routing; `null` is global's. */
async function levels(projectId: string | null, warnPct: number, pausePct: number) {
  const { providers, tiers, groups, sizeTiers } = structuredClone(DEFAULT_ROUTING);
  providers["claude-sub"] = { ...providers["claude-sub"], warnPct, pausePct };
  const scope = projectId === null ? "global" : "project";
  await routing.put({ scope, projectId, providers, tiers, groups, sizeTiers }, null);
}

const weekly = (usedPct: number) =>
  quota.save([
    {
      provider: "claude-sub",
      window: "weekly",
      usedPct,
      resetsAt: new Date(now.getTime() + 3_600_000).toISOString(),
      source: "test",
      takenAt: now.toISOString(),
      confidence: "high",
    },
  ]);

async function project(key: string) {
  const { id } = await tracker.createProject({ name: key, key, repos: [REPO.fullName] });
  return tracker.updateProject(id, { buildEnabled: true, runsAtOnce: 4 });
}

/** A project's agent PR #`n` that conflicts with main and whose required check failed. */
async function redConflictingPr(projectId: string, n: number) {
  const ticket = await tracker.createTicket(
    projectId,
    {
      type: "feature",
      title: `Ticket ${n}`,
      body: "Andy can't see it.",
      acceptanceCriteria: ["WHEN Andy looks THE SYSTEM SHALL show it"],
      size: "S",
      sizeReason: "small",
    },
    "andy",
  );
  await tracker.updateTicket(
    projectId,
    ticket.id,
    { stage: { to: "ready", forced: false, reason: null } },
    "andy",
  );
  // The build ran while there was room.
  await weekly(10);
  const run = await runs.start(projectId, ticket.id, "build");
  await runs.context(run.id, run.executor!);
  const url = `${REPO.url}/pull/${n}`;
  const branch = `agent/${ticket.key}/${run.id}`;
  await runs.report(run.id, run.executor!, {
    status: "succeeded",
    summary: "done",
    output: buildOutput,
    tokensIn: 1,
    tokensOut: 1,
    costUsd: 0,
    branch,
    pullRequest: url,
  });
  const headSha = sha(String(n % 10));
  host.pullRequests.set(n, {
    pullRequest: {
      number: n,
      state: "open",
      draft: false,
      title: ticket.title,
      bodyFirstLine: "",
      fromFork: false,
      intoDefaultBranch: true,
      headRef: branch,
      headSha,
      baseRef: "main",
      url,
    },
    files: { items: [], complete: true },
    checks: {
      items: [{ name: "ci", status: "completed", conclusion: "failure", sourceId: "15368", id: n }],
      complete: true,
    },
    commits: { items: [], complete: true },
  });
  host.conflictsWithDefault.add(headSha);
  return { ticket, buildId: run.id, number: n, headSha };
}

type Pr = Awaited<ReturnType<typeof redConflictingPr>>;

const dispatchers = [
  {
    step: "sync",
    run: (projectId: string) =>
      new SyncRuns(tracker, store, runs, host, clock, quota).defaultBranchMoved(projectId),
    waiting: async (pr: Pr) => (await store.get(pr.buildId))!.prSync?.waiting ?? null,
  },
  {
    step: "fix",
    run: async (projectId: string, pr: Pr) =>
      new CiFixRuns(tracker, store, runs, host, clock, quota).checkCompleted(
        (await tracker.getProject(projectId))!,
        { headSha: pr.headSha, pullRequestNumbers: [pr.number] },
      ),
    waiting: async (pr: Pr) => (await store.get(pr.buildId))!.prFix?.waiting ?? null,
  },
] as const;

describe.each(dispatchers)("$step tasks at the project's quota levels", (d) => {
  /** The weekly reading, then the dispatcher: tasks started and why the PR waits. */
  async function dispatch(projectId: string, pr: Pr, usedPct: number) {
    await weekly(usedPct);
    await d.run(projectId, pr);
    const all = await store.listForTicket(projectId, pr.ticket.id);
    return {
      started: all.filter((r) => r.step === d.step).length,
      waiting: await d.waiting(pr),
    };
  }
  const started = { started: 1, waiting: null };
  const held = { started: 0, waiting: "quota_reserve" };

  it("GivenAPauseLevelOf95_WhenTheWeekIsAt85_ThenItStarts", async () => {
    const { id } = await project("AI");
    await levels(id, 90, 95);
    expect(await dispatch(id, await redConflictingPr(id, 41), 85)).toEqual(started);
  });

  it("GivenTheWeekAtThePauseLevel_WhenDispatched_ThenNothingStarts", async () => {
    const { id } = await project("AI");
    await levels(id, 90, 90);
    expect(await dispatch(id, await redConflictingPr(id, 41), 90)).toEqual(held);
  });

  it("GivenNoRoutingOfItsOwn_WhenDispatched_ThenTheGlobalLevelsApply", async () => {
    const { id } = await project("AI");
    await levels(null, 90, 95);
    expect(await dispatch(id, await redConflictingPr(id, 41), 85)).toEqual(started);
  });

  it("GivenTwoProjectsWithDifferentLevels_WhenDispatched_ThenEachHoldsAtItsOwn", async () => {
    const high = await project("AI");
    const low = await project("LOW");
    await levels(high.id, 90, 95);
    await levels(low.id, 50, 60);
    const first = await redConflictingPr(high.id, 41);
    const second = await redConflictingPr(low.id, 42);
    expect(await dispatch(low.id, second, 65)).toEqual(held);
    expect(await dispatch(high.id, first, 65)).toEqual(started);
  });
});
