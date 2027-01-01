import {
  type ChangedFile,
  InMemoryCodeEventLog,
  InMemoryCodeHost,
  InMemoryCodeHostConnectionStore,
  InMemoryReviewDispatchLedger,
  InMemoryRunStore,
  InMemoryWorkTracker,
  type CodeHostEvent,
  type Project,
} from "@andy/contracts";
import { sign } from "@octokit/webhooks-methods";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { ownerOnlyAccess } from "../project-access";
import { openReviewRun, reviewOnPrUpdate, reviewsOnPrs, sweepReviews } from "./webhook-reviews";
import { WEBHOOK_PATH } from "./webhooks";

// AI-1433 (ADR-0715): a PR's new commit starts the reviews, and only their run gets the token.

const SECRET = "test-webhook-secret";
const REPO = "albernhagen/andy-intelligence";
const HEAD = "a".repeat(40);
const step = <T>(_name: string, fn: () => Promise<T>) => fn();
const event = (over: object = {}) =>
  ({
    kind: "pull_request",
    action: "synchronize",
    repo: REPO,
    deliveryId: "d",
    pullRequest: { number: 12 },
    ...over,
  }) as unknown as CodeHostEvent;

describe("reviewOnPrUpdate", () => {
  it("GivenAPrEvent_WhenItBringsACommitToAnEnabledProjectsRepo_ThenTheReviewsStart", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const project = { id: "ai", enabled: true } as Project;
    const start = vi.fn(async () => "started: run 1");
    await reviewOnPrUpdate(start, event(), project, step);
    expect(start).toHaveBeenCalledWith(project, REPO, 12);
    await reviewOnPrUpdate(start, event({ repo: "acme/managed" }), project, step);
    expect(start).toHaveBeenLastCalledWith(project, "acme/managed", 12);
    for (const over of [{ action: "closed" }, { action: "labeled" }, { kind: "check_run" }]) {
      await reviewOnPrUpdate(start, event(over), project, step);
    }
    await reviewOnPrUpdate(start, event(), { ...project, enabled: false }, step);
    await reviewOnPrUpdate(undefined, event(), project, step);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("GivenOneProjectsSweepFails_WhenSwept_ThenEveryOtherEnabledProjectStillGetsIts", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const listProjects = async () =>
      [
        { id: "ai", enabled: true },
        { id: "broken", enabled: true },
        { id: "paused", enabled: false },
        { id: "app", enabled: true },
      ] as Project[];
    const sweep = vi.fn(async (id: string) => {
      if (id === "broken") throw new Error("store down");
      return { lost: 0, restarted: 0 };
    });
    await sweepReviews({ sweep }, { listProjects });
    expect(sweep.mock.calls).toEqual([["ai"], ["broken"], ["app"]]);
    expect(log.mock.calls.flat().join()).toContain('"projectId":"broken","error":"store down"');
  });

  it("GivenNoReviewService_WhenWired_ThenNoRunIsAnOpenReview", () => {
    const tracker = new InMemoryWorkTracker();
    expect(reviewsOnPrs(null, tracker)).toEqual({});
    expect(openReviewRun(null, tracker)).toBeUndefined();
  });
});

describe.each([
  ["this repo", "albernhagen/andy-intelligence"],
  ["a managed repo", "acme/managed"],
])("reviews from main, webhook to secrets check, in %s", (_, REPO) => {
  async function setup() {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const tracker = new InMemoryWorkTracker();
    const project = await tracker.createProject({
      name: "andy-intelligence",
      key: "AI",
      repos: [REPO],
    });
    const host = new InMemoryCodeHost([
      { fullName: REPO, defaultBranch: "main", private: false, url: `https://github.com/${REPO}` },
    ]);
    host.files.set(".github/workflows/review-dispatch.yml", "name: Review from main\n");
    host.pullRequests.set(12, {
      pullRequest: {
        number: 12,
        state: "open",
        draft: false,
        title: "t",
        bodyFirstLine: "",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: "claude/x",
        headSha: HEAD,
        baseRef: "main",
        url: `https://github.com/${REPO}/pull/12`,
      },
      files: { items: [{ path: ".github/workflows/ci.yml" } as ChangedFile], complete: true },
      checks: { items: [], complete: true },
      commits: { items: [], complete: true },
    });
    host.listCommitsBetween = async () => ({
      status: "identical",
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
    const reviewDispatches = new InMemoryReviewDispatchLedger();
    const app = createApp({
      projectAccess: ownerOnlyAccess(),
      verifier: { verify: () => Promise.reject(new Error("no sign-in in these tests")) },
      allowedEmails: new Set(["andy@example.com"]),
      version: "test",
      webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
      tracker,
      runs: new InMemoryRunStore(),
      reviewDispatches,
      github: {
        publicUrl: "https://cp.example",
        connections,
        codeHostFor: () => host,
        events: new InMemoryCodeEventLog(),
        now: () => new Date("2026-12-31T00:00:00.000Z"),
      },
    });
    const deliver = async (name: string, body: unknown) => {
      const raw = JSON.stringify(body);
      return app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": name,
          "x-hub-signature-256": await sign(SECRET, raw),
          "x-github-delivery": crypto.randomUUID(),
        },
        body: raw,
      });
    };
    return { host, deliver, reviewDispatches, project };
  }

  const opened = {
    action: "opened",
    repository: { full_name: REPO, default_branch: "main" },
    sender: { login: "albernhagen", type: "User" },
    pull_request: {
      number: 12,
      state: "open",
      draft: false,
      merged: false,
      title: "t",
      body: "",
      html_url: `https://github.com/${REPO}/pull/12`,
      head: { ref: "claude/x", sha: HEAD, repo: { full_name: REPO } },
      base: { ref: "main", sha: "c".repeat(40), repo: { full_name: REPO, default_branch: "main" } },
    },
  };
  const waiting = (run: string) => ({
    action: "requested",
    environment: "review",
    event: "workflow_dispatch",
    deployment_callback_url: `https://api.github.com/repos/${REPO}/actions/runs/${run}/deployment_protection_rule`,
    repository: { full_name: REPO },
    pull_requests: [],
  });

  it("GivenAPrOpens_WhenItsReviewRunAsksForTheToken_ThenOnlyThatRunGetsIt", async () => {
    const { host, deliver, reviewDispatches, project } = await setup();
    expect((await deliver("pull_request", opened)).status).toBe(200);
    const record = (await reviewDispatches.get(project.id))?.dispatches[0];
    expect(record).toMatchObject({ pullNumber: 12, headSha: HEAD, status: "open", runId: "1" });
    // Someone with Actions write starts the same workflow, naming the same record.
    await host.dispatchWorkflow(REPO, "review-dispatch.yml", {
      pr_number: "12",
      dispatch_id: record!.id,
    });
    for (const { run } of host.workflowRuns.values()) run.headRepo = REPO;
    await deliver("deployment_protection_rule", waiting("1"));
    await deliver("deployment_protection_rule", waiting("2"));
    expect(host.runGateAnswers.map((a) => [a.runId, a.approved])).toEqual([
      ["1", true],
      ["2", false],
    ]);
  });
});
