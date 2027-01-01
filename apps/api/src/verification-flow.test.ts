import { CLAUDE_EXECUTOR_REF } from "@andy/github";
import {
  FakeHealthProbe,
  InMemoryDeploymentStore,
  InMemoryWatchdogQueue,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { DEPLOY_START_MS, VERIFYING_NEEDS_YOU_MS } from "@andy/domain";
import { sign } from "@octokit/webhooks-methods";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployWorkflowRef } from "./deployments";
import { REPO, createdApp, githubApp } from "./github/test-app";
import type { ActionsClaims } from "./github/token";
import { WEBHOOK_PATH } from "./github/webhooks";

/**
 * AI-188: M6.7: Verification run, end to end in-process: the real API, domain and executor
 * callbacks with only GitHub faked. A dev deploy's finish report starts one verify task for the
 * Verifying ticket it contains; the executor reads the deployed URL and commit from the run's
 * context; the verdict moves the ticket.
 */

const verify = async (jwt: string): Promise<ActionsClaims> => JSON.parse(jwt) as ActionsClaims;
const SHA = "d".repeat(40);
const URL_ = "https://ai-dev.example.run.app";

async function setup() {
  const deployments = new InMemoryDeploymentStore();
  const t = githubApp({ verifyActionsToken: verify }, { deployments });
  await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  let project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  project = await t.tracker.updateProject(project.id, {
    deployKind: "cloud-run",
    environments: "dev-and-prod",
    buildEnabled: true,
  });
  const ticket = await t.tracker.createTicket(
    project.id,
    {
      type: "feature",
      title: "Board",
      body: "b",
      acceptanceCriteria: ["WHEN Andy opens the board THE SYSTEM SHALL list tickets"],
      size: "S",
      sizeReason: "s",
    },
    "andy",
  );
  // ADR-0270: refine judged the criterion visible without sign-in, so the post-deploy check runs.
  await t.tracker.updateTicket(
    project.id,
    ticket.id,
    { fields: { postDeployCriteria: ticket.acceptanceCriteria } },
    "andy",
  );
  for (const to of ["ready", "in_progress", "ready_for_review", "verifying"] as const) {
    await t.tracker.updateTicket(
      project.id,
      ticket.id,
      { stage: { to, forced: true, reason: null } },
      "andy",
    );
  }
  await t.tracker.linkPullRequest(
    project.id,
    ticket.id,
    {
      number: 7,
      url: `https://github.com/${REPO}/pull/7`,
      state: "merged",
      mergeSha: "e".repeat(40),
    },
    "system",
  );
  const deployToken = JSON.stringify({
    repository: REPO,
    workflow_ref: deployWorkflowRef(REPO),
    job_workflow_ref: deployWorkflowRef(REPO),
    run_id: "99",
    sha: SHA,
  } satisfies ActionsClaims);
  const post = (path: string, body: unknown, token: string) =>
    t.call(path, { method: "POST", body: JSON.stringify(body) }, token);
  const deploy = async (status: "succeeded" | "failed") => {
    const started = await post(
      "/deployments",
      { imageDigest: `sha256:${"a".repeat(64)}`, environment: "dev", url: URL_ },
      deployToken,
    );
    expect(started.status).toBe(201);
    const { deploymentId } = (await started.json()) as { deploymentId: string };
    expect(
      (await post(`/deployments/${deploymentId}/finish`, { status }, deployToken)).status,
    ).toBe(200);
    return deploymentId;
  };
  const executorToken = (run: Run) =>
    JSON.stringify({
      repository: REPO,
      workflow_ref: `${REPO}/.github/workflows/agent-run.yml@refs/heads/main`,
      job_workflow_ref: CLAUDE_EXECUTOR_REF,
      run_id: run.executor!.externalId,
    } satisfies ActionsClaims);
  const reload = async (): Promise<Ticket> => (await t.tracker.getTicket(project.id, ticket.id))!;
  return { t, project, ticket, deployments, deploy, post, executorToken, reload };
}

describe("verification flow (AI-188)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenAVerifyingTicket_WhenItsDevDeploySucceedsAndTheVerdictPasses_ThenTheTicketIsDone", async () => {
    const s = await setup();

    const deploymentId = await s.deploy("succeeded");

    const [run] = await s.t.runs.listActive(s.project.id);
    expect(run).toMatchObject({ step: "verify", ticketId: null, deploymentId });
    expect(run!.verifyTicketIds).toEqual([s.ticket.id]);
    expect((await s.deployments.get(deploymentId))?.verification?.status).toBe("started");

    const context = await s.t.call(`/runs/${run!.id}/context`, {}, s.executorToken(run!));
    expect(context.status).toBe(200);
    expect(await context.json()).toMatchObject({
      step: "verify",
      ticket: null,
      verify: { url: URL_, gitSha: SHA },
    });

    const report = await s.post(
      `/runs/${run!.id}/report`,
      {
        status: "succeeded",
        summary: "{}",
        tokensIn: 1,
        tokensOut: 1,
        costUsd: 0,
        output: {
          summary: "The board lists tickets.",
          verdict: "pass",
          tests: [],
          tickets: [
            {
              key: s.ticket.key,
              verdict: "pass",
              criteria: [
                {
                  criterion: "lists tickets",
                  result: "pass",
                  reason: "",
                  evidence: [{ kind: "response", detail: "GET / 200: Board" }],
                },
              ],
            },
          ],
        },
      },
      s.executorToken(run!),
    );
    expect(report.status).toBe(200);
    expect((await s.reload()).stage).toBe("done");
    expect((await s.t.runs.get(run!.id))?.status).toBe("succeeded");
  });

  it("GivenAVerifyingTicket_WhenItsDevDeployFails_ThenItIsLeftToTheFixDeployTicketUnflagged", async () => {
    const s = await setup();

    await s.deploy("failed");

    // AI-659: a failed deploy run's one fix is its Fix deploy ticket, not a flag per ticket.
    expect(await s.reload()).toMatchObject({ stage: "verifying", needsAttention: false });
    expect(await s.t.runs.listActive(s.project.id)).toHaveLength(0);
  });
});

/**
 * AI-1516: a project that deploys with a workflow of its own, from GitHub's signed events and the
 * queue's delayed check alone.
 */
describe("own-workflow verification flow (AI-1516)", () => {
  const FILE = "deploy-prod.yml";
  const LIVE = "https://medi.example.com";
  const sha = (c: string) => c.repeat(40);
  const START = Date.parse("2026-12-31T12:00:00.000Z");

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"], now: START });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function setupOwn(deployUrl: string | null = LIVE) {
    const queue = new InMemoryWatchdogQueue();
    const health = new FakeHealthProbe();
    const t = githubApp(
      {},
      {
        deployments: new InMemoryDeploymentStore(),
        healthProbe: health,
        watchdog: {
          queue,
          publicUrl: "https://cp.example",
          invokerEmail: "tasks-invoker@example.iam.gserviceaccount.com",
          verifyInvokerToken: async (jwt: string) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    // Real YAML: the 5-minute check reads the workflow's triggers (AI-1563).
    t.host.files.set(
      `.github/workflows/${FILE}`,
      "name: Deploy prod\non:\n  push:\n    branches: [main]\n    paths: ['src/**']\n",
    );
    const { id } = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    await t.tracker.updateProject(id, {
      deployKind: "own-workflow",
      deployWorkflow: FILE,
      deployUrl,
      buildEnabled: true,
    });
    const criterion = "WHEN Andy opens the board THE SYSTEM SHALL list tickets";
    const ticket = await t.tracker.createTicket(
      id,
      {
        type: "feature",
        title: "Board",
        body: "b",
        acceptanceCriteria: [criterion],
        size: "S",
        sizeReason: "s",
      },
      "andy",
    );
    await t.tracker.updateTicket(
      id,
      ticket.id,
      {
        fields: { postDeployCriteria: [criterion] },
        stage: { to: "ready_for_review", forced: true, reason: null },
      },
      "andy",
    );
    let deliveries = 0;
    const deliver = async (event: string, payload: object) => {
      const body = JSON.stringify({
        repository: { full_name: REPO, default_branch: "main" },
        ...payload,
      });
      const res = await t.app.request(WEBHOOK_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": event,
          "x-github-delivery": `d-${++deliveries}`,
          "x-hub-signature-256": await sign(createdApp.webhookSecret, body),
        },
        body,
      });
      expect(res.status).toBe(200);
    };
    const merge = (mergeSha: string) =>
      deliver("pull_request", {
        action: "closed",
        pull_request: {
          number: 7,
          state: "closed",
          merged: true,
          draft: false,
          title: `${ticket.key}: Board`,
          body: "",
          html_url: `https://github.com/${REPO}/pull/7`,
          merge_commit_sha: mergeSha,
          head: { ref: `${ticket.key}/board`, sha: sha("f"), repo: { full_name: REPO } },
          base: { ref: "main", repo: { full_name: REPO } },
        },
      });
    /** A run of the named workflow ends; GitHub lists it for its commit from then on. */
    const runEnds = async (runId: number, commit: string, conclusion: string) => {
      const started = (await t.host.dispatchWorkflow(REPO, FILE, {}))!;
      t.host.workflowRuns.get(started.id)!.run.headSha = commit;
      await deliver("workflow_run", {
        action: "completed",
        workflow_run: {
          id: runId,
          name: "Deploy prod",
          event: "push",
          status: "completed",
          conclusion,
          head_branch: "main",
          head_sha: commit,
          html_url: `https://github.com/${REPO}/actions/runs/${runId}`,
          path: `.github/workflows/${FILE}`,
          head_repository: { full_name: REPO },
          run_started_at: new Date(Date.now() - 60_000).toISOString(),
          updated_at: new Date().toISOString(),
        },
      });
    };
    /** The queue delivers the ticket's Verifying checks due `ms` after the merge. */
    const checksAt = async (ms: number) => {
      vi.setSystemTime(START + ms);
      const outcomes: unknown[] = [];
      for (const c of queue.takeDue(new Date())) {
        if (c.kind !== "verifying") continue;
        const path = `/projects/${c.projectId}/tickets/${c.ticketId}/verifying-check`;
        const res = await t.call(path, { method: "POST" }, "invoker");
        outcomes.push([res.status, ((await res.json()) as { outcome: string }).outcome]);
      }
      return outcomes;
    };
    const reload = async () => (await t.tracker.getTicket(id, ticket.id))!;
    const fixes = async () =>
      (await t.tracker.listTickets(id)).filter((x) => x.title.startsWith("Fix deploy"));
    const comments = async () =>
      (await t.tracker.listEvents(id, ticket.id)).flatMap((e) =>
        e.kind === "comment" ? [e.body ?? ""] : [],
      );
    return { t, id, ticket, health, merge, runEnds, checksAt, reload, fixes, comments };
  }

  it("GivenARunCancelledForANewerOne_WhenTheNewerDeploySucceeds_ThenItSettlesTheWaitingTicket", async () => {
    const s = await setupOwn();
    await s.merge(sha("1"));
    expect((await s.reload()).stage).toBe("verifying");

    await s.runEnds(501, sha("1"), "cancelled");
    expect(await s.checksAt(DEPLOY_START_MS)).toEqual([[200, "deploying"]]);
    expect(await s.reload()).toMatchObject({ stage: "verifying", needsAttention: false });
    expect(s.health.asked).toEqual([]);

    await s.runEnds(502, sha("2"), "success");
    expect(s.health.asked).toEqual([`${LIVE}/health`]);
    const [run] = await s.t.runs.listActive(s.id);
    expect(run).toMatchObject({ step: "verify", verifyTicketIds: [s.ticket.id] });
    expect(run!.prompt).toContain(LIVE);
  });

  it("GivenAMergeThatStartsNoRun_WhenTheCheckIsDelivered_ThenDoneSayingSoAndNeverFlagged", async () => {
    const s = await setupOwn();
    await s.merge(sha("1"));
    expect(await s.checksAt(DEPLOY_START_MS)).toEqual([[200, "no_deploy"]]);
    expect((await s.comments()).at(-1)).toContain("This merge started no deploy");
    expect(await s.checksAt(VERIFYING_NEEDS_YOU_MS)).toEqual([[200, "left"]]);
    expect(await s.reload()).toMatchObject({ stage: "done", needsAttention: false });
  });

  it("GivenAWorkflowStartedByHandOnly_WhenTheCheckIsDelivered_ThenTheTicketWaits", async () => {
    const s = await setupOwn();
    s.t.host.files.set(`.github/workflows/${FILE}`, "on: workflow_dispatch\n");
    await s.merge(sha("1"));
    expect(await s.checksAt(DEPLOY_START_MS)).toEqual([[200, "deploy_unknown"]]);
    expect(await s.reload()).toMatchObject({ stage: "verifying", needsAttention: false });
  });

  it("GivenNoLiveUrl_WhenADeployFailsThenSucceeds_ThenOneFixIsFiledAndToldAndTheTicketIsDone", async () => {
    const s = await setupOwn(null);
    await s.merge(sha("1"));
    await s.runEnds(501, sha("1"), "failure");
    expect(await s.fixes()).toHaveLength(1);
    expect((await s.fixes())[0]!.body).toContain(`.github/workflows/${FILE}`);
    expect(await s.reload()).toMatchObject({ stage: "verifying", needsAttention: false });

    vi.setSystemTime(START + 60_000);
    await s.runEnds(502, sha("2"), "success");
    // Its build still runs, so the fix is told, not cancelled (the same rule as for cloud-run).
    const [fix, ...more] = await s.fixes();
    expect(more).toEqual([]);
    const told = JSON.stringify(await s.t.tracker.listEvents(s.id, fix!.id));
    expect(told).toContain("The deploy succeeded at 222222222222");
    expect(await s.reload()).toMatchObject({ stage: "done", verification: "not_verified" });
    expect((await s.comments()).at(-1)).toContain("no live URL set");
  });
});
