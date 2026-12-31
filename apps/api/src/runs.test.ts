import { CLAUDE_EXECUTOR_REF } from "@andy/github";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPO, createdApp, githubApp } from "./github/test-app";
import type { ActionsClaims } from "./github/token";
import { RUN_PACKAGES_MAX_BYTES, RUN_REPORT_MAX_BYTES } from "./runs";

/** Stand-in for Actions OIDC verification: the bearer is the JSON of its claims. */
const verify = async (jwt: string): Promise<ActionsClaims> => {
  if (!jwt.startsWith("{")) throw new Error("bad signature");
  return JSON.parse(jwt) as ActionsClaims;
};

async function setup(connected = true, platformSha?: string) {
  const t = githubApp({ verifyActionsToken: verify }, platformSha ? { platformSha } : {});
  if (connected) await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
  const project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
  const ticket = await t.tracker.createTicket(
    project.id,
    { type: "feature", title: "Board" },
    "andy",
  );
  await t.tracker.updateTicket(
    project.id,
    ticket.id,
    { fields: { upNextRank: "0000000001" } },
    "andy",
  );
  const runsPath = `/api/projects/${project.id}/tickets/${ticket.id}/runs`;
  const start = () =>
    t.call(runsPath, { method: "POST", body: JSON.stringify({ step: "refine" }) });
  /** Claims of the workflow run that was dispatched for `runId`. */
  const claimsFor = (externalId: string): ActionsClaims => ({
    repository: REPO,
    workflow_ref: `${REPO}/.github/workflows/agent-run.yml@refs/heads/main`,
    job_workflow_ref: CLAUDE_EXECUTOR_REF,
    run_id: externalId,
  });
  const callback = (path: string, claims: ActionsClaims | null, init: RequestInit = {}) =>
    t.call(path, init, claims ? JSON.stringify(claims) : null);
  return { ...t, project, ticket, runsPath, start, claimsFor, callback };
}

const result = {
  status: "succeeded",
  summary: "{}",
  tokensIn: 1000,
  tokensOut: 200,
  costUsd: 0.01,
  output: {
    summary: "**Ask**: a board",
    type: "feature",
    size: "S",
    sizeReason: "one screen",
    risk: "low",
    riskReason: "small",
    confidence: "high",
    confidenceReason: "clear",
    productImpact: "low",
    productImpactReason: "no user notices it",
    architectureImpact: "low",
    architectureImpactReason: "inside one component",
    outOfScope: [],
    touches: [],
    body: null,
    acceptanceCriteria: [],
    outcome: "ready",
    reason: null,
    children: [],
    gaps: [
      {
        question: "Kanban or list?",
        assumption: "Kanban",
        options: [],
        context: "Context for the question.",
        recommendation: { answer: "yes", reason: "the simplest" },
        cost: "direction",
        confidence: "unsure",
        urgency: "normal",
      },
    ],
  },
};

describe("run routes", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenGitHubIsConnected_WhenAndyStartsARefineRun_ThenItIsDispatchedAndListed", async () => {
    const { start, call, runsPath, host } = await setup();
    const res = await start();
    expect(res.status).toBe(201);
    const run = (await res.json()) as { id: string; status: string };
    expect(run.status).toBe("queued");
    expect([...host.workflowRuns.values()][0]?.inputs).toEqual({
      run_id: run.id,
      credential: "subscription",
    });
    const list = (await (await call(runsPath)).json()) as { id: string }[];
    expect(list.map((r) => r.id)).toEqual([run.id]);
  });

  it("GivenGitHubIsNotConnected_WhenARunIsStarted_Then502AndTheRunIsFailed", async () => {
    const { start, call, runsPath } = await setup(false);
    const res = await start();
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/isn't connected/);
    const [run] = (await (await call(runsPath)).json()) as { status: string }[];
    expect(run?.status).toBe("failed");
  });

  it("GivenARunInFlight_WhenAnotherIsStarted_Then409", async () => {
    const { start } = await setup();
    await start();
    expect((await start()).status).toBe(409);
  });

  it("GivenTheDialIsFull_WhenAndyStartsAnotherTicket_Then202QueuedNotAnError", async () => {
    const { start, tracker, project, call } = await setup();
    await tracker.updateProject(project.id, { runsAtOnce: 1 });
    await start();
    const other = await tracker.createTicket(project.id, { type: "chore", title: "Other" }, "andy");
    await tracker.updateTicket(
      project.id,
      other.id,
      { fields: { upNextRank: "0000000002" } },
      "andy",
    );
    const res = await call(`/api/projects/${project.id}/tickets/${other.id}/runs`, {
      method: "POST",
      body: JSON.stringify({ step: "refine" }),
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toMatchObject({
      queued: { step: "refine", message: expect.stringContaining("slot frees") },
    });
    expect((await tracker.getTicket(project.id, other.id))?.queuedStep).toBe("refine");
  });

  it("GivenAStepNotBuiltYet_WhenStarted_Then400", async () => {
    const { call, runsPath } = await setup();
    const res = await call(runsPath, { method: "POST", body: JSON.stringify({ step: "review" }) });
    expect(res.status).toBe(400);
  });

  it("GivenNoAndyToken_WhenRunsAreListed_Then401", async () => {
    const { call, runsPath } = await setup();
    expect((await call(runsPath, {}, null)).status).toBe(401);
  });
});

describe("fresh build route (AI-866)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const freshPath = (projectId: string, ticketId: string) =>
    `/api/projects/${projectId}/tickets/${ticketId}/fresh-build`;

  it("GivenATicketNotWaitingOnUsedUpFixTasks_WhenBuiltFresh_Then409AndNoBuildStarts", async () => {
    const { call, project, ticket, runs } = await setup();
    const res = await call(freshPath(project.id, ticket.id), { method: "POST" });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: expect.stringContaining("isn't waiting on used-up fix tasks"),
    });
    expect(await runs.listActive(project.id)).toEqual([]);
  });

  it("GivenNoAndyToken_WhenBuiltFresh_Then401", async () => {
    const { call, project, ticket } = await setup();
    expect((await call(freshPath(project.id, ticket.id), { method: "POST" }, null)).status).toBe(
      401,
    );
  });
});

describe("sync start route (AI-658)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  const syncPath = (projectId: string, ticketId: string) =>
    `/api/projects/${projectId}/tickets/${ticketId}/update-start`;

  it("GivenATicketNotFlaggedSyncCap_WhenASyncTaskIsStarted_Then409AndNoTaskStarts", async () => {
    const { call, project, ticket, runs } = await setup();
    const res = await call(syncPath(project.id, ticket.id), { method: "POST" });
    expect(res.status).toBe(409);
    expect(await runs.listActive(project.id)).toEqual([]);
  });

  it("GivenNoAndyToken_WhenASyncTaskIsStarted_Then401", async () => {
    const { call, project, ticket } = await setup();
    expect((await call(syncPath(project.id, ticket.id), { method: "POST" }, null)).status).toBe(
      401,
    );
  });
});

describe("run detail route (AI-101)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("GivenARunInTheProject_WhenAndyGetsIt_ThenTheRunIsReturned", async () => {
    const { start, call, project } = await setup();
    const run = (await (await start()).json()) as { id: string };
    const res = await call(`/api/projects/${project.id}/runs/${run.id}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string; step: string }).step).toBe("refine");
  });

  it("GivenARunInAnotherProject_WhenAndyGetsItUnderThisProject_Then404", async () => {
    const { start, call, tracker } = await setup();
    const run = (await (await start()).json()) as { id: string };
    const other = await tracker.createProject({ name: "Ops", key: "OPS", repos: [] });
    const res = await call(`/api/projects/${other.id}/runs/${run.id}`);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).not.toContain("refine");
  });

  it("GivenAnUnknownRunId_WhenAndyGetsIt_Then404", async () => {
    const { call, project } = await setup();
    expect((await call(`/api/projects/${project.id}/runs/no-such-run`)).status).toBe(404);
  });

  it("GivenNoAndyToken_WhenARunIsRead_Then401", async () => {
    const { start, call, project } = await setup();
    const run = (await (await start()).json()) as { id: string };
    expect((await call(`/api/projects/${project.id}/runs/${run.id}`, {}, null)).status).toBe(401);
  });
});

describe("run callbacks", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function dispatched(platformSha?: string) {
    const t = await setup(true, platformSha);
    const run = (await (await t.start()).json()) as {
      id: string;
      executor: { externalId: string };
    };
    return { ...t, run, claims: t.claimsFor(run.executor.externalId) };
  }

  it("GivenTheDispatchedWorkflowRun_WhenItAsksForContext_ThenItGetsItsInstructions", async () => {
    const { run, claims, callback } = await dispatched();
    const res = await callback(`/runs/${run.id}/context`, claims);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      runId: run.id,
      step: "refine",
      model: "claude-opus-5-6",
      maxTurns: 30,
    });
  });

  it("GivenTheImageNamesItsBuildCommit_WhenARunAsksForContext_ThenTheContextNamesItForTheProcedure", async () => {
    // AI-729: PLATFORM_SHA from the deploy reaches the executor as procedureSha.
    const { run, claims, callback } = await dispatched("b2".repeat(20));
    const res = await callback(`/runs/${run.id}/context`, claims);
    expect(await res.json()).toMatchObject({ procedureSha: "b2".repeat(20) });
  });

  it("GivenAnotherWorkflowRunOrWorkflow_WhenItAsks_Then403", async () => {
    const { run, claims, callback } = await dispatched();
    expect((await callback(`/runs/${run.id}/context`, { ...claims, run_id: "999" })).status).toBe(
      403,
    );
    const otherWorkflow = { ...claims, job_workflow_ref: claims.workflow_ref };
    expect((await callback(`/runs/${run.id}/context`, otherWorkflow)).status).toBe(403);
    expect(
      (await callback(`/runs/${run.id}/context`, { ...claims, repository: "evil/repo" })).status,
    ).toBe(403);
  });

  it("GivenNoOrAPartialToken_WhenCallingBack_Then401", async () => {
    const { run, claims, callback } = await dispatched();
    expect((await callback(`/runs/${run.id}/context`, null)).status).toBe(401);
    const noJob = { ...claims, job_workflow_ref: undefined };
    expect((await callback(`/runs/${run.id}/context`, noJob)).status).toBe(401);
  });

  it("GivenAnUnknownRun_WhenCallingBack_Then404", async () => {
    const { claims, callback } = await dispatched();
    expect((await callback(`/runs/nope/context`, claims)).status).toBe(404);
    expect((await callback(`/runs/..%2F..%2Fx/context`, claims)).status).toBe(404);
  });

  it("GivenAPackagesRequest_WhenSentWithoutItsOwnTokenOrShape_ThenItIsRefused (AI-1435)", async () => {
    const { run, claims, callback } = await dispatched();
    const send = (body: unknown, by: ActionsClaims | null = claims, id = run.id) =>
      callback(`/runs/${id}/packages`, by, { method: "POST", body: JSON.stringify(body) });
    const good = { error: "pnpm couldn't add zod: 404" };
    expect((await send(good, null)).status).toBe(401);
    expect((await send(good, { ...claims, run_id: "999" })).status).toBe(403);
    expect((await send(good, claims, "nope")).status).toBe(404);
    expect((await send({ baseSha: "main", files: [] })).status).toBe(400);
    const workflow = { path: ".github/workflows/ci.yml", content: "x" };
    const lock = { path: "pnpm-lock.yaml", content: "x" };
    expect((await send({ baseSha: "a".repeat(40), files: [workflow, lock] })).status).toBe(400);
    expect((await send({ error: "x".repeat(RUN_PACKAGES_MAX_BYTES) })).status).toBe(413);
    // Only a build may ask: this is a refine task.
    expect((await send(good)).status).toBe(403);
  });

  it("GivenTheRunReports_WhenReplayed_ThenRecordedOnceAndTheTicketGetsTheSummaryAndQuestions", async () => {
    const { run, claims, callback, tracker, project, ticket } = await dispatched();
    const report = () =>
      callback(`/runs/${run.id}/report`, claims, { method: "POST", body: JSON.stringify(result) });
    expect(await (await report()).json()).toEqual({ result: "recorded" });
    expect(await (await report()).json()).toEqual({ result: "duplicate" });
    const comments = (await tracker.listEvents(project.id, ticket.id)).filter(
      (e) => e.actor === `agent:${run.id}`,
    );
    expect(comments.filter((e) => e.kind === "comment").map((e) => e.body)).toEqual([
      "**Ask**: a board\n\nAsked 1 question(s): answer them in Needs you.",
    ]);
    expect((await tracker.listQuestions({ ticketId: ticket.id })).map((q) => q.text)).toEqual([
      "Kanban or list?",
    ]);
    // A finished run can't be restarted by asking for context again.
    expect((await callback(`/runs/${run.id}/context`, claims)).status).toBe(409);
  });

  it("GivenARefineRunAskedAQuestion_WhenAndyAnswersItOverTheApi_ThenItIsRecordedAndTheTicketIsReady", async () => {
    const { run, claims, callback, call, tracker, project, ticket } = await dispatched();
    await tracker.updateTicket(
      project.id,
      ticket.id,
      {
        fields: {
          body: "Andy can't see tickets.",
          acceptanceCriteria: ["When Andy opens the board, the system shall list tickets."],
        },
      },
      "andy",
    );
    await callback(`/runs/${run.id}/report`, claims, {
      method: "POST",
      body: JSON.stringify(result),
    });
    const [question] = await tracker.listQuestions({ ticketId: ticket.id });
    // AI-27: a run's question id is `<runId>-q<n>`, not a UUID.
    expect(question?.id).toBe(`${run.id}-q1`);

    const res = await call(`/api/questions/${question?.id}/answer`, {
      method: "POST",
      body: JSON.stringify({ answer: "Kanban" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "answered", answer: "Kanban" });
    expect(await tracker.getTicket(project.id, ticket.id)).toMatchObject({
      stage: "ready",
      needsAttention: false,
    });
  });

  it("GivenAQuestionIdThatIsNotAnId_WhenAnswered_Then400", async () => {
    const { call } = await dispatched();
    const answer = (id: string) =>
      call(`/api/questions/${id}/answer`, {
        method: "POST",
        body: JSON.stringify({ answer: "x" }),
      });
    expect((await answer("..%2F..%2Ftickets")).status).toBe(400);
    expect((await answer("a.b")).status).toBe(400);
    expect((await answer("x".repeat(65))).status).toBe(400);
    expect((await answer("unknown-q1")).status).toBe(404);
  });

  it("GivenAMalformedOrOversizedReport_WhenPosted_Then400Or413", async () => {
    const { run, claims, callback } = await dispatched();
    const post = (body: string) =>
      callback(`/runs/${run.id}/report`, claims, { method: "POST", body });
    expect((await post(JSON.stringify({ ...result, status: "done" }))).status).toBe(400);
    expect((await post("not json")).status).toBe(400);
    const huge = JSON.stringify({ ...result, summary: "x".repeat(RUN_REPORT_MAX_BYTES) });
    expect((await post(huge)).status).toBe(413);
  });
});
