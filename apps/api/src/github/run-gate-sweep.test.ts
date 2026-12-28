import { InMemoryCodeHost, InMemoryWorkTracker } from "@andy/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RUN_GATE_SWEEP_REPOS_MAX,
  RUN_GATE_SWEEP_RUNS_MAX,
  RUN_GATE_SWEEP_RUNS_PER_REPO,
  RUN_GATE_SWEEP_SKIP_TTL_MS,
  RunGateSweep,
} from "./run-gate-sweep";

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
  opts: { trigger?: string; headBranch?: string; prNumbers?: number[] } = {},
) {
  host.workflowRuns.set(id, {
    repo,
    workflow: "agent-run.yml",
    inputs: {},
    run: {
      id,
      name: "agent",
      trigger: opts.trigger ?? "pull_request",
      status: "queued",
      conclusion: null,
      headBranch: opts.headBranch ?? "agent/AI-1",
      headSha: HEAD,
      url: `https://github.com/${repo}/actions/runs/${id}`,
      headRepo: repo,
    },
  });
  host.waitingRuns.set(id, {
    repo,
    waitingSince,
    prNumbers: opts.prNumbers ?? [12],
    environments: envs,
  });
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

  it("GivenManyNewerRunsWaitingOnOtherEnvironments_WhenSwept_ThenAnOlderSecretsCheckIsStillAnswered", async () => {
    // Twelve newer runs wait on a deploy's reviewers; the older one waits on the secrets check.
    for (let i = 0; i < 12; i++) addRun(host, REPO, String(200 + i), OLD, ["production"]);
    addRun(host, REPO, "77", "2026-12-26T11:00:00.000Z", ["review"]);
    expect(RUN_GATE_SWEEP_RUNS_PER_REPO).toBeGreaterThan(12);
    const s = sweep();
    const first = await s.run();
    expect(host.runGateAnswers.map((a) => a.runId)).toEqual(["77"]);
    // Only the judged run counts against the judgement cap.
    expect(first).toMatchObject({ read: 13, runs: 1, approved: 1, capped: false });
    // The runs waiting on other environments are remembered, so the next pass reads none.
    const read = vi.spyOn(host, "listRunGateEnvironments");
    const second = await s.run();
    expect(read).not.toHaveBeenCalled();
    expect(second).toMatchObject({ read: 0, runs: 0 });
  });

  it("GivenAPullRequestRunListedWithNoPr_WhenSwept_ThenItIsLeftWaitingNotRefused", async () => {
    addRun(host, REPO, "77", OLD, ["agent"], { prNumbers: [] });
    const report = await sweep().run();
    expect(host.runGateAnswers).toEqual([]);
    expect(report).toMatchObject({ runs: 0, notPosted: 1, refused: 0 });
  });

  it("GivenMorePrRunsListedWithNoPrThanTheCap_WhenSweptTwice_ThenAnAnswerableRunIsStillJudged", async () => {
    // Newer PR runs with no listed PR (fork PRs, closed PRs) outnumber the judgement cap.
    for (let i = 0; i < RUN_GATE_SWEEP_RUNS_MAX + 5; i++) {
      addRun(host, REPO, String(300 + i), OLD, ["agent"], { prNumbers: [] });
    }
    addRun(host, REPO, "77", "2026-12-26T11:00:00.000Z", ["review"]);
    const s = sweep();
    const first = await s.run();
    expect(host.runGateAnswers.map((a) => a.runId)).toEqual(["77"]);
    expect(first).toMatchObject({ runs: 1, approved: 1, capped: false });
    // The PR-less runs are remembered, so the next pass reads none of them.
    const read = vi.spyOn(host, "listRunGateEnvironments");
    await s.run();
    expect(read).not.toHaveBeenCalled();
  });

  it("GivenARememberedRunWhoseWaitChanges_WhenSwept_ThenItIsReadAgain", async () => {
    addRun(host, REPO, "77", OLD, ["production"]);
    const s = sweep();
    await s.run();
    expect(host.runGateAnswers).toEqual([]);
    // A later job waits on the secrets check and `waitingSince` moves with it.
    addRun(host, REPO, "77", "2026-12-26T11:46:00.000Z", ["review"]);
    await s.run();
    expect(host.runGateAnswers.map((a) => a.runId)).toEqual(["77"]);
  });

  it("GivenARememberedRunWhoseWaitingSinceStaysTheSame_WhenTheMemoryExpires_ThenItIsReadAgain", async () => {
    addRun(host, REPO, "88", OLD, ["production"]);
    let now = NOW;
    const s = new RunGateSweep({ codeHost: host, tracker, now: () => now });
    await s.run();
    addRun(host, REPO, "88", OLD, ["review"]);
    await s.run();
    expect(host.runGateAnswers).toEqual([]);
    now = new Date(NOW.getTime() + RUN_GATE_SWEEP_SKIP_TTL_MS);
    await s.run();
    expect(host.runGateAnswers.map((a) => a.runId)).toEqual(["88"]);
  });

  it("GivenAPushRunOnTheDefaultBranch_WhenSwept_ThenItIsJudgedWithoutAPr", async () => {
    host.commitRanges.set(`main...${HEAD}`, {
      status: "identical",
      commits: { items: [], complete: true },
      files: { items: [], complete: true },
    });
    addRun(host, REPO, "77", OLD, ["agent"], {
      trigger: "push",
      headBranch: "main",
      prNumbers: [],
    });
    const report = await sweep().run();
    expect(host.runGateAnswers.map((a) => a.approved)).toEqual([true]);
    expect(report.approved).toBe(1);
  });
});
