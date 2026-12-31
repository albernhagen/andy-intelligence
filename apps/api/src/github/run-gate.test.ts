import {
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { sign } from "@octokit/webhooks-methods";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import type { TokenVerifier } from "../auth";
import { ownerOnlyAccess } from "../project-access";
import { WEBHOOK_PATH } from "./webhooks";

// AI-1113 (ADR-0596): the run gate answers `deployment_protection_rule` deliveries.

const SECRET = "test-webhook-secret";
const REPO = "albernhagen/andy-intelligence";
const HEAD = "a".repeat(40);
const verifier: TokenVerifier = {
  verify: () => Promise.reject(new Error("no sign-in in these tests")),
};

const payload = (repo = REPO, prs = [{ number: 12 }]) => ({
  action: "requested",
  environment: "review",
  event: "pull_request",
  deployment_callback_url: `https://api.github.com/repos/${repo}/actions/runs/77/deployment_protection_rule`,
  repository: { full_name: repo },
  pull_requests: prs,
});

describe("run gate webhook", () => {
  let host: InMemoryCodeHost;
  let app: ReturnType<typeof createApp>;

  beforeEach(async () => {
    const tracker = new InMemoryWorkTracker();
    await tracker.createProject({ name: "andy-intelligence", key: "AI", repos: [REPO] });
    host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
      { fullName: "other/repo", defaultBranch: "main", private: false, url: "https://x.test" },
    ]);
    host.workflowRuns.set("77", {
      repo: REPO,
      workflow: "security-review.yml",
      inputs: {},
      run: {
        id: "77",
        name: "security-review",
        trigger: "pull_request",
        status: "queued",
        conclusion: null,
        headBranch: "agent/AI-1",
        headSha: HEAD,
        url: `https://github.com/${REPO}/actions/runs/77`,
        headRepo: REPO,
      },
    });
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
    const connections = new InMemoryCodeHostConnectionStore();
    await connections.save({
      appId: "1",
      slug: "andy-intelligence",
      clientId: "Iv1",
      owner: "albernhagen",
      privateKey: "PEM",
      webhookSecret: SECRET,
      connectedAt: "2026-11-03T00:00:00.000Z",
    });
    app = createApp({
      projectAccess: ownerOnlyAccess(),
      verifier,
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      github: {
        publicUrl: "https://cp.example",
        connections,
        codeHostFor: () => host,
        events: new InMemoryCodeEventLog(),
        now: () => new Date("2026-12-26T00:00:00.000Z"),
      },
    });
  });

  async function deliver(body: unknown) {
    const raw = JSON.stringify(body);
    return app.request(WEBHOOK_PATH, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "deployment_protection_rule",
        "x-hub-signature-256": await sign(SECRET, raw),
        "x-github-delivery": "72d3162e-cc78-11e3-81ab-4c9367dc0958",
      },
      body: raw,
    });
  }

  const range = (paths: string[]) => ({
    status: "diverged" as const,
    commits: { items: [], complete: true },
    files: { items: paths, complete: true },
  });

  it("GivenAPrChangingNoProtectedPath_WhenDelivered_ThenTheRunIsApproved", async () => {
    host.commitRanges.set(`main...${HEAD}`, range(["apps/web/a.ts"]));
    const res = await deliver(payload());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "approved" });
    expect(host.runGateAnswers).toEqual([
      {
        repo: REPO,
        runId: "77",
        environment: "review",
        approved: true,
        comment: "Andy Intelligence secrets check: PR #12 changes no file a job with secrets runs.",
      },
    ]);
  });

  it("GivenAPrChangingAWorkflow_WhenDelivered_ThenTheRunIsRefusedAndARedeliveryAnswersNothingNew", async () => {
    host.commitRanges.set(`main...${HEAD}`, range([".github/workflows/security-review.yml"]));
    expect(await (await deliver(payload())).json()).toEqual({ result: "refused" });
    expect(await (await deliver(payload())).json()).toEqual({
      result: "not_posted",
      decided: false,
    });
    expect(host.runGateAnswers.map((a) => a.approved)).toEqual([false]);
  });

  it("GivenAnInfraPrAskingForPlan_WhenDelivered_ThenOnlyAndysApprovalOfTheRunOpensIt", async () => {
    // AI-1451 (ADR-0720).
    host.commitRanges.set(`main...${HEAD}`, range(["infra/control-plane/main.tf"]));
    const plan = { ...payload(), environment: "plan" };
    expect(await (await deliver(plan)).json()).toEqual({ result: "refused" });
    host.runGateAnswers.length = 0;
    host.runGate.approvals.set("77", [
      { state: "approved", environments: ["plan-approval"], by: "albernhagen", byPerson: true },
    ]);
    expect(await (await deliver(plan)).json()).toEqual({ result: "approved" });
  });

  it("GivenAFailedAnswer_WhenDelivered_ThenA500SoGitHubRedelivers", async () => {
    host.commitRanges.set(`main...${HEAD}`, range([]));
    host.answerRunGate = vi.fn(() => Promise.reject(new Error("down")));
    expect((await deliver(payload())).status).toBe(500);
  });

  it("GivenAnUnregisteredRepoOrABadPayload_WhenDelivered_ThenNothingIsAnswered", async () => {
    expect((await deliver(payload("other/repo"))).status).toBe(202);
    expect((await deliver({ action: "requested" })).status).toBe(400);
    expect(host.runGateAnswers).toEqual([]);
  });
});
