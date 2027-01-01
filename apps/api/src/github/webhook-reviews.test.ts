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
import { ReviewDispatches } from "@andy/domain";
import { toCodeHostEvent } from "@andy/github";
import { createApp } from "../app";
import { ownerOnlyAccess } from "../project-access";
import {
  openReviewRun,
  reviewOnPrEdit,
  reviewOnPrUpdate,
  reviewOverrideOnPr,
  reviewsOnPrs,
  sweepReviews,
} from "./webhook-reviews";
import { deliveryHandler } from "./webhook-delivery";
import type { WebhookDeps } from "./webhook-deps";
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
        { id: "ai", enabled: true, repos: ["a/one", "a/two"] },
        { id: "broken", enabled: true, repos: ["b/one"] },
        { id: "paused", enabled: false, repos: ["c/one"] },
        { id: "app", enabled: true, repos: ["d/one"] },
      ] as Project[];
    const sweep = vi.fn(async (id: string) => {
      if (id === "broken") throw new Error("store down");
      return { lost: 0, restarted: 0 };
    });
    const catchUp = vi.fn(async () => 0);
    await sweepReviews({ sweep, catchUp }, { listProjects });
    // AI-1520: then each repo's open PRs.
    expect(catchUp.mock.calls).toEqual([
      ["ai", "a/one"],
      ["app", "d/one"],
      ["ai", "a/two"],
    ]);
    expect(sweep.mock.calls).toEqual([["ai"], ["broken"], ["app"]]);
    expect(log.mock.calls.flat().join()).toContain('"projectId":"broken","error":"store down"');
  });

  it("GivenAFailingOverrideOrEdit_WhenDelivered_ThenItIsLoggedAndTheDeliveryGoesOn", async () => {
    const lines = vi.spyOn(console, "log").mockImplementation(() => {});
    const project = { id: "ai", enabled: true } as Project;
    const fail = vi.fn(async () => Promise.reject(new Error("store down")));
    await reviewOverrideOnPr(fail, event({ action: "unlabeled" }), project, step);
    await reviewOnPrEdit(fail, event({ action: "edited" }), project, step);
    expect(fail).toHaveBeenCalledTimes(3); // the label twice
    expect(lines.mock.calls.filter(([l]) => String(l).includes("store down"))).toHaveLength(2);
    // A disabled project's, or another action's, never gets there.
    await reviewOverrideOnPr(fail, event(), { ...project, enabled: false }, step);
    await reviewOnPrEdit(fail, event({ action: "labeled" }), project, step);
    expect(fail).toHaveBeenCalledTimes(3);
    // A managed repo's does (AI-1521).
    await reviewOverrideOnPr(fail, event({ repo: "acme/managed" }), project, step);
    expect(fail).toHaveBeenCalledTimes(5);
  });

  it("GivenALabelChangeFailsOnce_WhenDelivered_ThenItIsTriedAgain", async () => {
    const once = vi.fn(async () => "withdrawn").mockRejectedValueOnce(new Error("store down"));
    const lines = vi.spyOn(console, "log").mockImplementation(() => {});
    await reviewOverrideOnPr(
      once,
      event({ action: "unlabeled" }),
      { id: "ai", enabled: true } as Project,
      step,
    );
    expect(once).toHaveBeenCalledTimes(2);
    expect(lines.mock.calls.some(([l]) => String(l).includes("withdrawn"))).toBe(true);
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
    const deliver = async (name: string, body: unknown, id: string = crypto.randomUUID()) => {
      const raw = JSON.stringify(body);
      return app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": name,
          "x-hub-signature-256": await sign(SECRET, raw),
          "x-github-delivery": id,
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

  // AI-1520 (ADR-0784): the branch rules name the connected App (id 1) for both reviews.
  it("GivenRulesNamingTheApp_WhenADraftTurnsReady_ThenItsPassesBecomeRunningRequiredChecks", async () => {
    const t = await setup();
    t.host.appId = "1";
    t.host.requiredChecks = ["security-review", "adversarial-review"].map((name) => ({
      name,
      sourceId: "1",
    }));
    const pr = t.host.pullRequests.get(12)!;
    pr.files.items = [{ path: "apps/web/src/a.tsx" } as ChangedFile];
    pr.pullRequest.draft = true;
    await t.deliver("pull_request", opened);
    const now = async () =>
      (await t.host.listHeadChecks(REPO, HEAD)).items.map(
        (c) => `${c.name}: ${c.conclusion ?? c.status}`,
      );
    expect(await now()).toEqual(["security-review: success", "adversarial-review: success"]);
    pr.pullRequest.draft = false;
    await t.deliver("pull_request", { ...opened, action: "ready_for_review" });
    expect(await now()).toEqual([
      "security-review: in_progress",
      "adversarial-review: in_progress",
    ]);
    expect(t.host.workflowRuns.size).toBe(1);
  });

  // AI-1519 (ADR-0759): labels and description edits, from GitHub's payload to the check.
  const LABEL = "review-accepted";
  const person = { login: REPO.split("/")[0], type: "User" }; // the repo's owner
  const workflow = { login: "github-actions[bot]", type: "Bot" };
  const change = (action: string, minute: number, sender: object, more: object = {}) => ({
    ...opened,
    action,
    sender,
    pull_request: { ...opened.pull_request, updated_at: `2026-12-31T00:0${minute}:00Z` },
    ...more,
  });

  async function failedReview() {
    const t = await setup();
    await t.deliver("pull_request", opened);
    const dispatches = new ReviewDispatches({ ledger: t.reviewDispatches, codeHost: t.host });
    const record = (await t.reviewDispatches.get(t.project.id))!.dispatches[0]!;
    await dispatches.report(t.project.id, REPO, record.id, "1", {
      headSha: HEAD,
      results: [
        { role: "security", verdict: "passed", body: "ok" },
        { role: "adversarial", verdict: "failed", body: "findings" },
      ],
    });
    const check = () =>
      t.host.postedChecks.filter((c) => c.check.name === "adversarial-review-main").at(-1)!.check
        .conclusion;
    const setLabels = (labels: string[]) =>
      (t.host.pullRequests.get(12)!.pullRequest.labels = labels);
    return { ...t, check, setLabels };
  }

  it("GivenAFailedReview_WhenLabelled_ThenOnlyTheOwnersLabelPassesItAndAnyRemovalRestoresIt", async () => {
    const t = await failedReview();
    const label = { label: { name: LABEL } };
    t.setLabels([LABEL]);
    await t.deliver("pull_request", change("labeled", 1, workflow, label));
    expect(t.check()).toBe("failure");
    await t.deliver("pull_request", change("labeled", 2, person, label));
    expect(t.check()).toBe("success");
    t.setLabels([]);
    await t.deliver("pull_request", change("unlabeled", 3, workflow, label));
    expect(t.check()).toBe("failure");
  });

  it("GivenOneEditDeliveredTwice_WhenHandled_ThenOneReviewStarts", async () => {
    const t = await failedReview();
    const edit = change("edited", 1, person, { changes: { body: { from: "old" } } });
    await t.deliver("pull_request", change("edited", 1, workflow, { changes: { body: {} } }));
    await t.deliver("pull_request", change("edited", 1, person, { changes: { title: {} } }));
    expect(t.host.workflowRuns.size).toBe(1);
    await t.deliver("pull_request", edit, "one-delivery");
    await t.deliver("pull_request", edit, "one-delivery");
    expect(t.host.workflowRuns.size).toBe(2);
    expect(t.check()).toBe("failure");
  });

  it("GivenALabelRemoved_WhenDelivered_ThenTheCheckIsBackBeforeThePrIsJudgedForAMerge", async () => {
    const order: string[] = [];
    const host = new InMemoryCodeHost();
    const tracker = new InMemoryWorkTracker();
    const handle = deliveryHandler(
      {
        codeHost: host,
        tracker,
        runs: new InMemoryRunStore(),
        onReviewOverride: async () => {
          await new Promise((done) => setTimeout(done, 20));
          order.push("check restored");
          return null;
        },
        autoOfferSessionPr: async () => {
          order.push("judged");
          return "waits";
        },
      } as unknown as WebhookDeps,
      () => new Date(),
    );
    const project = {
      id: "ai",
      key: "AI",
      repos: [REPO],
      enabled: true,
      mergeMode: "all-clean",
    } as Project;
    const record = toCodeHostEvent(
      {
        event: "pull_request",
        deliveryId: "d",
        projectId: "ai",
        receivedAt: "2026-12-31T00:00:00.000Z",
      },
      change("unlabeled", 1, person, { label: { name: LABEL } }),
    );
    vi.spyOn(console, "log").mockImplementation(() => {});
    await handle({
      record,
      result: "recorded",
      project,
      delivery: "webhook",
      receivedMs: Date.now(),
    });
    expect(order).toEqual(["check restored", "judged"]);
  });
});
