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
  const { app, connections, tracker } = githubApp({}, { taskEvals });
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
  return { taskEvals, deliver };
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
