import { InMemoryCodeHost, InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RUN_GATE_SWEEP_REPOS_MAX, RUN_GATE_SWEEP_RUNS_MAX, RunGateSweep } from "./run-gate-sweep";

// AI-1276: the sweep answers secrets checks whose webhook delivery was missed.

const REPO = "albernhagen/andy-intelligence";
const HEAD = "a".repeat(40);
const NOW = new Date("2026-12-26T12:00:00.000Z");
const OLD = "2026-12-26T11:45:00.000Z"; // 15 minutes waiting
const FRESH = "2026-12-26T11:55:00.000Z"; // 5 minutes waiting

function addRun(
  host: InMemoryCodeHost,
  repo: string,
  id: string,
  waitingSince: string,
  envs: string[],
) {
  host.workflowRuns.set(id, {
    repo,
    workflow: "agent-run.yml",
    inputs: {},
    run: {
      id,
      name: "agent",
      trigger: "pull_request",
      status: "queued",
      conclusion: null,
      headBranch: "agent/AI-1",
      headSha: HEAD,
      url: `https://github.com/${repo}/actions/runs/${id}`,
      headRepo: repo,
    },
  });
  host.waitingRuns.set(id, { repo, waitingSince, prNumbers: [12], environments: envs });
}

describe("RunGateSweep", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  const sweep = () => new RunGateSweep({ codeHost: host, tracker, now: () => NOW });

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "andy-intelligence", key: "AI", repos: [REPO] });
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.pullRequests.set(12, {
      pullRequest: {
        number: 12,
        state: "open",
        draft: false,
        title: "t",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "agent/AI-1",
        headSha: HEAD,
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/12`,
      },
      files: { items: [], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    host.commitRanges.set(`main...${HEAD}`, {
      status: "diverged",
      commits: { items: [], complete: true },
      files: { items: ["apps/web/a.ts"], complete: true },
    });
  });

  it("GivenARunWaitingMoreThanTenMinutes_WhenSwept_ThenItIsAnsweredWithTheSameRule", async () => {
    addRun(host, REPO, "77", OLD, ["review"]);
    const report = await sweep().run();
    expect(host.runGateAnswers).toEqual([
      {
        repo: REPO,
        runId: "77",
        environment: "review",
        approved: true,
        comment: "Andy Intelligence secrets check: PR #12 changes no file a job with secrets runs.",
      },
    ]);
    expect(report).toMatchObject({ repos: 1, runs: 1, approved: 1, refused: 0, capped: false });
  });

  it("GivenAProtectedPathChange_WhenSwept_ThenTheRunIsRefused", async () => {
    host.commitRanges.set(`main...${HEAD}`, {
      status: "diverged",
      commits: { items: [], complete: true },
      files: { items: [".github/workflows/x.yml"], complete: true },
    });
    addRun(host, REPO, "77", OLD, ["agent"]);
    const report = await sweep().run();
    expect(host.runGateAnswers.map((a) => a.approved)).toEqual([false]);
    expect(report.refused).toBe(1);
  });

  it("GivenARunWaitingUnderTenMinutes_WhenSwept_ThenItIsLeftToItsWebhook", async () => {
    addRun(host, REPO, "77", FRESH, ["review"]);
    const report = await sweep().run();
    expect(host.runGateAnswers).toEqual([]);
    expect(report.runs).toBe(0);
  });

  it("GivenAnEnvironmentThatIsNotGated_WhenSwept_ThenOnlyTheGatedOneIsAnswered", async () => {
    addRun(host, REPO, "77", OLD, ["production", "agent"]);
    await sweep().run();
    expect(host.runGateAnswers.map((a) => a.environment)).toEqual(["agent"]);
  });

  it("GivenARepoNoProjectNames_WhenSwept_ThenItsRunsAreNotRead", async () => {
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
      { fullName: "other/repo", defaultBranch: "main", private: false, url: "https://x.test" },
    ]);
    addRun(host, "other/repo", "88", OLD, ["agent"]);
    await sweep().run();
    expect(host.runGateAnswers).toEqual([]);
  });

  it("GivenMoreRunsThanTheCap_WhenSwept_ThenAtMostTheCapIsJudgedAndTheReportSaysCapped", async () => {
    const many = RUN_GATE_SWEEP_RUNS_MAX + 5;
    // Several repos, each with up to the per-repo page of old runs.
    const repos = Array.from({ length: 4 }, (_, i) => `albernhagen/r${i}`);
    host = new InMemoryCodeHost(
      repos.map((r) => ({
        fullName: r,
        defaultBranch: "main",
        private: false,
        url: "https://x.test",
      })),
    );
    await tracker.createProject({ name: "more", key: "MO", repos });
    for (let i = 0; i < many; i++)
      addRun(host, repos[i % repos.length]!, String(100 + i), OLD, ["agent"]);
    const report = await sweep().run();
    expect(report.runs).toBe(RUN_GATE_SWEEP_RUNS_MAX);
    expect(host.runGateAnswers.length).toBeLessThanOrEqual(RUN_GATE_SWEEP_RUNS_MAX);
    expect(report.capped).toBe(true);
  });

  it("GivenMoreReposThanTheCap_WhenSweptTwice_ThenTheSecondPassStartsWhereTheFirstStopped", async () => {
    const repos = Array.from(
      { length: RUN_GATE_SWEEP_REPOS_MAX + 3 },
      (_, i) => `albernhagen/r${String(i).padStart(2, "0")}`,
    );
    await tracker.createProject({ name: "more", key: "MO", repos });
    const listed: string[] = [];
    const list = host.listWaitingRuns.bind(host);
    host.listWaitingRuns = async (repo, max) => {
      listed.push(repo);
      return list(repo, max);
    };
    const s = sweep();
    const first = await s.run();
    expect(first).toMatchObject({ repos: RUN_GATE_SWEEP_REPOS_MAX, capped: true });
    expect(listed).toHaveLength(RUN_GATE_SWEEP_REPOS_MAX);
    listed.length = 0;
    await s.run();
    // The second pass reads the repos the first one didn't reach, then wraps to the start.
    const sorted = [REPO, ...repos].sort((a, b) => a.localeCompare(b));
    expect(listed.slice(0, 4)).toEqual(sorted.slice(RUN_GATE_SWEEP_REPOS_MAX));
    expect(listed[4]).toBe(sorted[0]);
  });

  it("GivenAFailedRead_WhenSwept_ThenItIsCountedAndTheOtherReposAreStillRead", async () => {
    await tracker.createProject({ name: "b", key: "BB", repos: ["albernhagen/b"] });
    addRun(host, REPO, "77", OLD, ["review"]);
    const list = host.listWaitingRuns.bind(host);
    host.listWaitingRuns = async (repo, max) => {
      if (repo === "albernhagen/b") throw new Error("boom");
      return list(repo, max);
    };
    const report = await sweep().run();
    expect(report).toMatchObject({ failed: 1, approved: 1 });
  });
});
