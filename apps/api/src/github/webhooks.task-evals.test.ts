import { InMemoryTaskEvalStore, type TaskEvalRun } from "@andy/contracts";
import { sign } from "@octokit/webhooks-methods";
import { describe, expect, it } from "vitest";
import { REPO, githubApp } from "./test-app";
import { WEBHOOK_PATH } from "./webhooks";

/** AI-882: a merged platform PR whose task eval run passed makes that run main's baseline. */

const SECRET = "test-webhook-secret";
const AT = "2026-11-02T11:00:00.000Z";

const prRun = (pullRequest: number, state: "passed" | "failed"): TaskEvalRun => ({
  id: `e-${pullRequest}`,
  status: "finished",
  startedBy: "system",
  trigger: "Started by hand",
  cases: [
    {
      caseId: "a-build",
      step: "build",
      project: "AI",
      ticketKey: "AI-1",
      state: "passed",
      runId: null,
      projectId: null,
      model: "opus",
      modelVersion: null,
      effort: null,
      costUsd: 1,
      turns: 10,
      capped: false,
      blocked: false,
      failureCause: null,
      reason: null,
      failedCheck: null,
      criteriaMet: null,
      criteriaTotal: null,
      configuration: null,
      seconds: null,
    },
  ],
  stopReason: null,
  routeKey: "a-build=opus/-",
  verdict: {
    state,
    passRate: 100,
    costPerCompletedUsd: 1,
    baselineRunId: "e0",
    baselinePassRate: 100,
    baselineCostPerCompletedUsd: 1,
    reasons: [],
  },
  harnessSha: "c".repeat(40),
  pullRequest,
  mergedAt: null,
  branch: null,
  waitingPullRequests: [],
  testsChange: true,
  weekly: false,
  configurations: [],
  comparison: null,
  createdAt: AT,
  updatedAt: AT,
  endedAt: AT,
});

const merged = (number: number, repo = REPO, headSha = "c".repeat(40)) => ({
  action: "closed",
  repository: { full_name: repo, default_branch: "main" },
  pull_request: {
    number,
    state: "closed",
    merged: true,
    merge_commit_sha: "e".repeat(40),
    draft: false,
    title: "AI-1: A procedure change",
    head: { ref: "AI-1/procedure", sha: headSha, repo: { full_name: repo } },
    base: { ref: "main" },
    html_url: `https://github.com/${repo}/pull/${number}`,
  },
});

async function setup() {
  const taskEvals = new InMemoryTaskEvalStore();
  const { app, connections, tracker, host } = githubApp({}, { taskEvals });
  await connections.save({
    appId: "1",
    slug: "andy-intelligence",
    clientId: "Iv1",
    owner: "albernhagen",
    privateKey: "PEM",
    webhookSecret: SECRET,
    connectedAt: "2026-11-03T00:00:00.000Z",
  });
  await tracker.createProject({ name: "andy-intelligence", key: "AI", repos: [REPO] });
  let n = 0;
  const deliver = async (payload: unknown) => {
    const body = JSON.stringify(payload);
    return app.request(WEBHOOK_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": `72d3162e-cc78-11e3-81ab-4c9367dc09${String(++n).padStart(2, "0")}`,
        "x-hub-signature-256": await sign(SECRET, body),
      },
      body,
    });
  };
  return { taskEvals, deliver, host };
}

describe("task eval runs on a platform PR merge (AI-882)", () => {
  it("GivenAMergedPlatformPrWhoseEvalRunPassed_WhenDelivered_ThenThatRunBecomesMains", async () => {
    const { taskEvals, deliver } = await setup();
    await taskEvals.put(prRun(31, "passed"), null);
    await taskEvals.put(prRun(32, "failed"), null);

    expect((await deliver(merged(31))).status).toBe(200);
    expect((await deliver(merged(32))).status).toBe(200);

    expect((await taskEvals.get("e-31"))!.mergedAt).not.toBeNull();
    expect((await taskEvals.get("e-32"))!.mergedAt).toBeNull();
  });

  it("GivenAMergedPlatformPrWithAHeadItsRunNeverTested_WhenDelivered_ThenTheRunStaysUnmerged", async () => {
    const { taskEvals, deliver } = await setup();
    await taskEvals.put(prRun(33, "passed"), null);

    expect((await deliver(merged(33, REPO, "d".repeat(40)))).status).toBe(200);

    expect((await taskEvals.get("e-33"))!.mergedAt).toBeNull();
  });
});

/** AI-884: a ready same-repo PR that changes harness files starts a run on its head. */

const updated = (
  action: string,
  number: number,
  over: { draft?: boolean; fork?: boolean } = {},
) => ({
  action,
  repository: { full_name: REPO, default_branch: "main" },
  pull_request: {
    number,
    state: "open",
    merged: false,
    draft: over.draft ?? false,
    title: "AI-1: A procedure change",
    head: {
      ref: "AI-1/procedure",
      sha: "b".repeat(40),
      repo: { full_name: over.fork ? "someone/andy-intelligence" : REPO },
    },
    base: { ref: "main" },
    html_url: `https://github.com/${REPO}/pull/${number}`,
  },
});

const CASE = {
  id: "a-build",
  step: "build",
  project: "AI",
  why: "A small build.",
  baseSha: "a".repeat(40),
  knownGoodSha: "c".repeat(40),
  ticket: {
    key: "AI-1",
    title: "A ticket",
    body: "Body",
    acceptanceCriteria: ["The page shall show it."],
    size: "S",
  },
  hiddenTests: ["a.test.ts"],
};

describe("task eval runs on a platform PR that changes the harness (AI-884)", () => {
  async function withHarnessPr(number: number, paths: string[]) {
    const ctx = await setup();
    ctx.host.files.set("platform/evals/tasks/a-build.json", JSON.stringify(CASE));
    ctx.host.pullRequests.set(number, {
      pullRequest: {
        number,
        state: "open",
        draft: false,
        title: "AI-1: A procedure change",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "AI-1/procedure",
        headSha: "b".repeat(40),
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/${number}`,
      },
      files: { items: paths.map((path) => ({ path, previousPath: null })), complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    return ctx;
  }

  it.each(["opened", "ready_for_review", "synchronize", "reopened"])(
    "GivenAReadyPrChangingAProcedure_WhenDelivered%s_ThenARunStartsOnItsHead",
    async (action) => {
      const { taskEvals, deliver } = await withHarnessPr(40, ["platform/procedures/build.md"]);
      expect((await deliver(updated(action, 40))).status).toBe(200);
      const runs = await taskEvals.listRecent(20);
      expect(runs.map((r) => [r.pullRequest, r.harnessSha])).toEqual([[40, "b".repeat(40)]]);
    },
  );

  it("GivenAPrChangingNoHarnessPath_WhenOpened_ThenNoRunStarts", async () => {
    const { taskEvals, deliver } = await withHarnessPr(41, ["apps/api/src/main.ts"]);
    expect((await deliver(updated("opened", 41))).status).toBe(200);
    expect(await taskEvals.listRecent(20)).toEqual([]);
  });

  it("GivenADraftOrForkPr_WhenOpened_ThenNoRunStarts", async () => {
    const { taskEvals, deliver } = await withHarnessPr(42, ["platform/procedures/build.md"]);
    expect((await deliver(updated("opened", 42, { draft: true }))).status).toBe(200);
    expect((await deliver(updated("opened", 42, { fork: true }))).status).toBe(200);
    expect(await taskEvals.listRecent(20)).toEqual([]);
  });

  it("GivenAHarnessPr_WhenEditedOrLabeled_ThenNoRunStarts", async () => {
    const { taskEvals, deliver } = await withHarnessPr(43, ["platform/procedures/build.md"]);
    expect((await deliver(updated("edited", 43))).status).toBe(200);
    expect((await deliver(updated("labeled", 43))).status).toBe(200);
    expect(await taskEvals.listRecent(20)).toEqual([]);
  });
});
