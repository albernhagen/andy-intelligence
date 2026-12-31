import {
  ConfigChange,
  InMemoryConfigChangeStore,
  InMemoryEpicBreakdownStore,
  InMemoryImproveRunStore,
  InMemoryMilestoneStore,
  InMemoryStallStore,
  InMemorySystemReviewStore,
  InMemoryTaskEvalStore,
  InMemoryWatchdogQueue,
} from "@andy/contracts";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUBLIC_URL, REPO, createdApp, githubApp } from "./github/test-app";
import { Hono } from "hono";
import type { AuthEnv } from "./auth";
import {
  GITHUB_LIMIT_PATH,
  OPEN_PR_PASS_PATH,
  STALL_CHECK_PATH,
  invokerTokenVerifier,
  registerRunWatchdog,
} from "./watchdog";

const INVOKER = "tasks-invoker@p.iam.gserviceaccount.com";
const START = new Date("2026-11-04T12:00:00.000Z");
const AFTER_DEADLINE = new Date("2026-11-04T12:46:00.000Z");

describe("invokerTokenVerifier", () => {
  async function keys() {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
    const verify = invokerTokenVerifier(PUBLIC_URL, INVOKER, createLocalJWKSet({ keys: [jwk] }));
    const sign = (claims: JWTPayload, issuer = "https://accounts.google.com", aud = PUBLIC_URL) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(issuer)
        .setAudience(aud)
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    return { verify, sign };
  }
  const invoker = { email: INVOKER, email_verified: true };

  it("GivenAGoogleTokenForTheInvoker_WhenVerified_ThenAccepted", async () => {
    const { verify, sign } = await keys();
    await expect(verify(await sign(invoker))).resolves.toBeUndefined();
  });

  it("GivenAnotherServiceAccount_WhenVerified_ThenRejected", async () => {
    const { verify, sign } = await keys();
    await expect(
      verify(await sign({ ...invoker, email: "x@p.iam.gserviceaccount.com" })),
    ).rejects.toThrow();
    await expect(verify(await sign({ ...invoker, email_verified: false }))).rejects.toThrow();
  });

  it("GivenTheWrongAudienceOrIssuer_WhenVerified_ThenRejected", async () => {
    const { verify, sign } = await keys();
    await expect(verify(await sign(invoker, undefined, "https://x.run.app"))).rejects.toThrow();
    await expect(
      verify(await sign(invoker, "https://token.actions.githubusercontent.com")),
    ).rejects.toThrow();
  });
});

describe("run watchdog endpoint", () => {
  let now: Date;

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    now = START;
  });

  async function setup() {
    const queue = new InMemoryWatchdogQueue();
    const t = githubApp(
      { now: () => now },
      {
        watchdog: {
          queue,
          publicUrl: PUBLIC_URL,
          invokerEmail: INVOKER,
          // Stand-in for Google verification: only the literal "invoker" passes.
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    const project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    const ticket = await t.tracker.createTicket(
      project.id,
      { type: "feature", title: "B" },
      "andy",
    );
    await t.tracker.updateTicket(
      project.id,
      ticket.id,
      { fields: { upNextRank: "0000000001" } },
      "andy",
    );
    const res = await t.call(`/api/projects/${project.id}/tickets/${ticket.id}/runs`, {
      method: "POST",
      body: JSON.stringify({ step: "refine" }),
    });
    const run = (await res.json()) as { id: string };
    const check = (token: string | null = "invoker", id = run.id) =>
      t.call(`/runs/${id}/watchdog`, { method: "POST" }, token);
    return { ...t, queue, run, check };
  }

  it("GivenARunIsStarted_WhenDispatched_ThenItsCheckIsQueued", async () => {
    const { queue, run } = await setup();
    expect(queue.checks.get(run.id)).toEqual({ runId: run.id, at: "2026-11-04T12:45:00.000Z" });
  });

  it("GivenNoOrAWrongToken_WhenCalled_Then401AndTheRunIsUntouched", async () => {
    const { check, runs, run } = await setup();
    now = AFTER_DEADLINE;
    expect((await check(null)).status).toBe(401);
    expect((await check("andy")).status).toBe(401);
    expect((await runs.get(run.id))?.status).toBe("queued");
  });

  // AI-1495: an agent job GitHub never starts.
  it("GivenAJobQueuedOverTenMinutes_WhenTheRunnerCheckArrives_ThenItStartsAgain_AndNoTokenIs401", async () => {
    const { t, host, runs, run } = await setup().then((s) => ({ t: s, ...s }));
    const check = (token: string | null, id = run.id) =>
      t.call(`/runs/${id}/runner-check`, { method: "POST" }, token);
    const job = (status: "queued" | "in_progress") => [
      {
        name: "agent-run / context",
        status: "completed" as const,
        skipped: false,
        createdAt: null,
      },
      { name: "agent-run / agent", status, skipped: false, createdAt: START.toISOString() },
    ];
    host.runJobs.set("1", job("queued"));
    now = new Date(START.getTime() + 11 * 60_000);
    expect((await check(null)).status).toBe(401);
    expect((await check("andy")).status).toBe(401);
    expect(host.workflowRuns.size).toBe(1);
    expect((await check("invoker", "a_b")).status).toBe(404);
    const res = await check("invoker");
    expect([res.status, await res.json()]).toEqual([200, { outcome: "restarted" }]);
    expect(host.workflowRuns.get("1")?.run.conclusion).toBe("cancelled");
    expect(host.workflowRuns.get("2")?.inputs.run_id).toBe(run.id);
    host.runJobs.set("2", job("in_progress"));
    expect(await (await check("invoker")).json()).toEqual({ outcome: "started" });
    expect((await runs.get(run.id))?.runnerWaitSince).toBeNull();
  });

  it("GivenAKilledWorkflowAtTheDeadline_WhenTheCheckArrives_ThenRetriedAndAReplayIsANoOp", async () => {
    const { check, host, runs, run } = await setup();
    const wf = host.workflowRuns.get("1")!;
    wf.run = { ...wf.run, status: "completed", conclusion: "cancelled" };
    now = AFTER_DEADLINE;
    const res = await check();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "retried" });
    expect((await runs.get(run.id))?.status).toBe("cancelled");
    expect(await (await check()).json()).toEqual({ outcome: "settled" });
    expect(host.workflowRuns.size).toBe(2);
  });

  it("GivenACheckBeforeTheDeadline_WhenItArrives_Then503SoTheQueueRetriesLater", async () => {
    const { check } = await setup();
    expect((await check()).status).toBe(503);
  });

  it("GivenAMalformedRunId_WhenCalled_Then404", async () => {
    const { check } = await setup();
    expect((await check("invoker", "a.b")).status).toBe(404);
  });
});

describe("Verifying check endpoint (AI-181)", () => {
  // The tracker stamps events with the system clock, so the test moves that clock.
  const at = (iso: string) => vi.setSystemTime(new Date(iso));

  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.useFakeTimers({ toFake: ["Date"] });
    at(START.toISOString());
  });
  afterEach(() => vi.useRealTimers());

  async function setup() {
    const queue = new InMemoryWatchdogQueue();
    const t = githubApp(
      {},
      {
        watchdog: {
          queue,
          publicUrl: PUBLIC_URL,
          invokerEmail: INVOKER,
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    const project = await t.tracker.createProject({ name: "AI", key: "AI", repos: [REPO] });
    await t.tracker.updateProject(project.id, { deployKind: "cloud-run" });
    const ticket = await t.tracker.createTicket(project.id, { type: "chore", title: "B" }, "andy");
    const stage = (to: string, force = false) =>
      t.call(`/api/projects/${project.id}/tickets/${ticket.id}/stage`, {
        method: "POST",
        body: JSON.stringify({ to, force }),
      });
    expect((await stage("ready_for_review", true)).status).toBe(200);
    expect((await stage("verifying")).status).toBe(200);
    const check = (token: string | null = "invoker", id = ticket.id) =>
      t.call(`/projects/${project.id}/tickets/${id}/verifying-check`, { method: "POST" }, token);
    return { ...t, queue, project, ticket, check };
  }

  it("GivenAMoveIntoVerifying_WhenMade_ThenItsCheckIsQueuedTwoHoursLater", async () => {
    const { queue, project, ticket } = await setup();
    // AI-981: the boot also queues the hourly open PR pass. AI-1012: the hand move into Ready
    // for review queued its one-hour no-PR check on the same kind and route.
    // AI-1082: each move also queued its project's dispatch tick.
    expect(
      [...queue.queued.values()].filter((c) => c.kind !== "open_pr_pass" && c.kind !== "dispatch"),
    ).toEqual([
      {
        kind: "verifying",
        projectId: project.id,
        ticketId: ticket.id,
        at: "2026-11-04T13:00:00.000Z",
      },
      {
        kind: "verifying",
        projectId: project.id,
        ticketId: ticket.id,
        at: "2026-11-04T14:00:00.000Z",
      },
    ]);
  });

  it("GivenNoOrAWrongToken_WhenCalled_Then401AndTheTicketIsUntouched", async () => {
    const { check, tracker, project, ticket } = await setup();
    at("2026-11-04T14:01:00.000Z");
    expect((await check(null)).status).toBe(401);
    expect((await check("andy")).status).toBe(401);
    expect((await tracker.getTicket(project.id, ticket.id))?.needsAttention).toBe(false);
  });

  it("GivenTwoHoursInVerifying_WhenTheCheckArrives_ThenFlaggedNeedsYou", async () => {
    const { check, tracker, project, ticket } = await setup();
    at("2026-11-04T14:01:00.000Z");
    const res = await check();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "flagged" });
    expect((await tracker.getTicket(project.id, ticket.id))?.needsAttention).toBe(true);
  });

  it("GivenACheckBeforeTwoHours_WhenItArrives_Then503SoTheQueueRetriesLater", async () => {
    const { check } = await setup();
    at("2026-11-04T13:58:00.000Z");
    expect((await check()).status).toBe(503);
  });

  it("GivenAMalformedTicketId_WhenCalled_Then404", async () => {
    const { check } = await setup();
    expect((await check("invoker", "a.b")).status).toBe(404);
  });
});

describe("Autopilot draft check endpoint (AI-720)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));

  function setup() {
    const t = githubApp(
      {},
      {
        configChanges: new InMemoryConfigChangeStore(),
        milestones: new InMemoryMilestoneStore(),
        epicBreakdowns: new InMemoryEpicBreakdownStore(),
        watchdog: {
          queue: new InMemoryWatchdogQueue(),
          publicUrl: PUBLIC_URL,
          invokerEmail: INVOKER,
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    const check = (token: string | null = "invoker", epic = "e1") =>
      t.call(`/projects/ai/epics/${epic}/autopilot-check`, { method: "POST" }, token);
    return { check };
  }

  it("GivenNoOrAWrongToken_WhenCalled_Then401", async () => {
    const { check } = setup();
    expect((await check(null)).status).toBe(401);
    expect((await check("andy")).status).toBe(401);
  });

  it("GivenNoWaitingDraft_WhenTheCheckArrives_ThenNotWaiting", async () => {
    const res = await setup().check();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "not_waiting" });
  });

  it("GivenAMalformedEpicId_WhenCalled_Then404", async () => {
    expect((await setup().check("invoker", "a.b")).status).toBe(404);
  });

  it.each([
    ["approved", 200],
    ["early", 503],
  ] as const)("GivenTheCheckOutcome%s_WhenItArrives_ThenStatus%s", async (outcome, status) => {
    const app = new Hono<AuthEnv>();
    const check = vi.fn(async () => outcome);
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      autopilotDrafts: { check },
    });
    const res = await app.request("/projects/ai/epics/e1/autopilot-check", {
      method: "POST",
      headers: { authorization: "Bearer invoker" },
    });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ outcome });
    expect(check).toHaveBeenCalledWith("ai", "e1");
  });
});

describe("Autopilot retry check route (AI-924)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));

  function setup() {
    const app = new Hono<AuthEnv>();
    const pass = vi.fn(async () => []);
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      autopilotTasks: { pass },
    });
    const call = (token: string | null = "invoker", project = "ai") =>
      app.request(`/projects/${project}/autopilot-retry`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, pass };
  }

  it("GivenTheInvokersToken_WhenTheCheckArrives_ThenAnAutopilotPassRuns", async () => {
    const { call, pass } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ actions: 0 });
    expect(pass).toHaveBeenCalledWith("ai", null);
  });

  it("GivenNoOrAWrongTokenOrABadProject_WhenCalled_ThenNothingRuns", async () => {
    const { call, pass } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("andy")).status).toBe(401);
    expect((await call("invoker", "a.b")).status).toBe(404);
    expect(pass).not.toHaveBeenCalled();
  });
});

describe("dispatch check route (AI-1082)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));

  function setup() {
    const app = new Hono<AuthEnv>();
    const dispatch = vi.fn(async () => null);
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      dispatch,
    });
    const call = (token: string | null = "invoker", project = "ai") =>
      app.request(`/projects/${project}/dispatch`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, dispatch };
  }

  it("GivenTheInvokersToken_WhenTheCheckArrives_ThenTheProjectsTickRuns", async () => {
    const { call, dispatch } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ dispatched: true });
    expect(dispatch).toHaveBeenCalledWith("ai");
  });

  it("GivenNoOrAWrongTokenOrABadProject_WhenCalled_ThenNothingRuns", async () => {
    const { call, dispatch } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("andy")).status).toBe(401);
    expect((await call("invoker", "a.b")).status).toBe(404);
    expect(dispatch).not.toHaveBeenCalled();
  });
});

describe("source ruleset route (AI-1141)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));
  const SHA = "e".repeat(40);

  function setup(sourceRuleset: () => Promise<unknown>) {
    const app = new Hono<AuthEnv>();
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      sourceRuleset,
    });
    return (token: string | null = "invoker", sha = SHA) =>
      app.request(`/github/source-ruleset/7/${sha}`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
  }

  it("GivenTheInvokersToken_WhenTheCheckArrives_ThenItRunsAndAnswers200", async () => {
    const run = vi.fn(async () => "AI-1");
    expect((await setup(run)()).status).toBe(200);
    expect(run).toHaveBeenCalledWith({ number: 7, mergeSha: SHA });
  });

  it("GivenTheCheckFails_WhenItArrives_ThenAnswers503SoTheQueueDeliversItAgain", async () => {
    const run = vi.fn(async () => {
      throw new Error("HTTP 502");
    });
    expect((await setup(run)()).status).toBe(503);
  });

  it("GivenNoTokenOrABadSha_WhenItArrives_ThenNothingRuns", async () => {
    const run = vi.fn(async () => null);
    const call = setup(run);
    expect((await call(null)).status).toBe(401);
    expect((await call("invoker", "nope")).status).toBe(404);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("settings retry route (AI-966)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));

  function setup() {
    const app = new Hono<AuthEnv>();
    const retry = vi.fn(async (_projectId: string, _attempt: number) => [
      { repo: "albernhagen/medi", result: "applied" as const, sections: [] },
    ]);
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      settingsRetry: { retry },
    });
    const call = (token: string | null = "invoker", project = "medi", attempt = "2") =>
      app.request(`/projects/${project}/settings-retry/${attempt}`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, retry };
  }

  it("GivenTheInvokersToken_WhenTheRetryArrives_ThenTheProjectsSettingsAreAppliedAgain", async () => {
    const { call, retry } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      results: [{ repo: "albernhagen/medi", result: "applied" }],
    });
    expect(retry).toHaveBeenCalledWith("medi", 2);
  });

  it("GivenTheFirstTry_WhenAnUpdateMergeQueuedIt_ThenTheSettingsAreApplied", async () => {
    // AI-1285: a managed repo's update merge queues its apply as try 1.
    const { call, retry } = setup();
    expect((await call("invoker", "medi", "1")).status).toBe(200);
    expect(retry).toHaveBeenCalledWith("medi", 1);
  });

  it("GivenNoTokenABadProjectOrABadAttempt_WhenCalled_ThenNothingRuns", async () => {
    const { call, retry } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("invoker", "a.b")).status).toBe(404);
    expect((await call("invoker", "medi", "0")).status).toBe(404);
    expect((await call("invoker", "medi", "99")).status).toBe(404);
    expect(retry).not.toHaveBeenCalled();
  });
});

describe("update retry route (AI-1059)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));

  function setup() {
    const app = new Hono<AuthEnv>();
    const retryUpdate = vi.fn(async (_projectId: string) => [
      { repo: "albernhagen/medi", result: "opened" as const, number: 7, files: 2 },
    ]);
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      updateRetry: { retryUpdate },
    });
    const call = (token: string | null = "invoker", project = "medi") =>
      app.request(`/projects/${project}/update-retry`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, retryUpdate };
  }

  it("GivenTheInvokersToken_WhenTheRetryArrives_ThenTheProjectsUpdateRunsOnceMore", async () => {
    const { call, retryUpdate } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ results: [{ repo: "albernhagen/medi", result: "opened" }] });
    expect(retryUpdate).toHaveBeenCalledWith("medi");
  });

  it("GivenNoTokenOrABadProject_WhenCalled_ThenNothingRuns", async () => {
    const { call, retryUpdate } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("invoker", "a.b")).status).toBe(404);
    expect(retryUpdate).not.toHaveBeenCalled();
  });
});

describe("hourly open PR pass (AI-981)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function setup() {
    const queue = new InMemoryWatchdogQueue();
    const t = githubApp(
      {},
      {
        watchdog: {
          queue,
          publicUrl: PUBLIC_URL,
          invokerEmail: INVOKER,
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    const project = await t.tracker.createProject({ name: "Trail", key: "TRL", repos: [REPO] });
    const pass = (token: string | null = "invoker") =>
      t.call(OPEN_PR_PASS_PATH, { method: "POST" }, token);
    return { ...t, queue, project, pass };
  }

  it("GivenTheAppBoots_WhenRoutesRegister_ThenTheNextPassIsQueued", async () => {
    const { queue } = await setup();
    await vi.waitFor(() =>
      expect([...queue.queued.values()].map((c) => c.kind)).toContain("open_pr_pass"),
    );
  });

  it("GivenNoOrAWrongToken_WhenCalled_Then401", async () => {
    const { pass } = await setup();
    expect((await pass(null)).status).toBe(401);
    expect((await pass("andy")).status).toBe(401);
  });

  it("GivenTheInvoker_WhenThePassArrives_ThenEachProjectIsReportedAndTheNextPassQueued", async () => {
    const { pass, project } = await setup();
    const res = await pass();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { next: string; projects: { projectId: string }[] };
    expect(body.next).toEqual(expect.any(String));
    // Builds are off for a new project: skipped, nothing read.
    expect(body.projects).toEqual([
      expect.objectContaining({ projectId: project.id, skipped: "builds_off", prs: [] }),
    ]);
  });

  it("GivenTheInvoker_WhenAProjectsPassArrives_ThenOnlyThatProjectIsPassedAndNothingQueued", async () => {
    // AI-995: queued after a settings apply; it doesn't chain the hourly pass.
    const { call, project, queue } = await setup();
    await vi.waitFor(() => expect(queue.queued.size).toBeGreaterThan(0));
    const before = queue.queued.size;
    const res = await call(`/projects/${project.id}/open-pr-pass`, { method: "POST" }, "invoker");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      result: expect.objectContaining({ projectId: project.id, skipped: "builds_off", prs: [] }),
    });
    expect(queue.queued.size).toBe(before);
  });

  it("GivenNoTokenOrABadProject_WhenAProjectsPassIsCalled_ThenNothingRuns", async () => {
    const { call, project } = await setup();
    expect(
      (await call(`/projects/${project.id}/open-pr-pass`, { method: "POST" }, null)).status,
    ).toBe(401);
    expect((await call("/projects/a.b/open-pr-pass", { method: "POST" }, "invoker")).status).toBe(
      404,
    );
  });
});

describe("weekly system reviews pass (AI-588)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function setup(
    extra: {
      improveRuns?: InMemoryImproveRunStore;
      configChanges?: InMemoryConfigChangeStore;
    } = {},
  ) {
    const queue = new InMemoryWatchdogQueue();
    const t = githubApp(
      {},
      {
        systemReviews: new InMemorySystemReviewStore(),
        ...extra,
        watchdog: {
          queue,
          publicUrl: PUBLIC_URL,
          invokerEmail: INVOKER,
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    await t.connections.save({ ...createdApp, connectedAt: "2026-11-03T00:00:00Z" });
    const project = await t.tracker.createProject({ name: "Trail", key: "TRL", repos: [REPO] });
    const pass = (token: string | null = "invoker") =>
      t.call("/system-reviews/weekly-pass", { method: "POST" }, token);
    return { ...t, queue, project, pass };
  }

  it("GivenTheImproveStore_WhenThePassArrives_ThenTheProjectsWeeklyImproveTaskStartsToo", async () => {
    const improveRuns = new InMemoryImproveRunStore();
    const { pass, runs, project, tracker } = await setup({ improveRuns });
    await tracker.updateProject(project.id, { runsAtOnce: 5 });

    const res = await pass();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { improve: unknown[] };
    expect(body.improve).toEqual([
      { projectId: project.id, outcome: "started", runId: expect.any(String) },
    ]);
    expect(await runs.listActive(project.id)).toEqual(
      expect.arrayContaining([expect.objectContaining({ step: "improve", ticketId: null })]),
    );
  });

  it("GivenAWaitingRepeatedProblem_WhenThePassStartsImprove_ThenTheRealWiringReadsAndTakesIt", async () => {
    // AI-1186: the `repeated` port built in services/runs.ts from the late config proposals.
    const improveRuns = new InMemoryImproveRunStore();
    const configChanges = new InMemoryConfigChangeStore();
    const { pass, runs, project, tracker } = await setup({ improveRuns, configChanges });
    await tracker.updateProject(project.id, { runsAtOnce: 5 });
    const now = new Date().toISOString();
    await configChanges.recordForImprove(
      ConfigChange.parse({
        id: "cc-1",
        entity: "agent-config",
        entityId: "AGENTS.md",
        diff: {
          source: "review_findings",
          file: "AGENTS.md",
          kind: "missing-test",
          proposedText: "## A rule",
          pulls: [1, 2, 3].map((number) => ({ repo: REPO, number })),
          examples: [],
        },
        actor: "agent",
        reason: "repeated",
        status: "for_improve",
        createdAt: now,
        appliedAt: null,
        projectId: project.id,
        dedupeKey: `findings:${project.id}:missing-test`,
        decidedBy: "system",
        decidedAt: now,
      }),
      20,
    );

    expect((await pass()).status).toBe(200);
    const [improve] = (await runs.listActive(project.id)).filter((r) => r.step === "improve");
    expect(improve?.prompt).toContain('"repeatedProblems":[{"id":"cc-1"');
    expect(await configChanges.listForImprove(project.id)).toEqual([]);
    expect((await configChanges.get("cc-1"))?.decidedBy).toBe(`agent:${improve?.id}`);
  });

  it("GivenTheAppBoots_WhenRoutesRegister_ThenTheNextPassIsQueued", async () => {
    const { queue } = await setup();
    await vi.waitFor(() =>
      // AI-981: the hourly open PR pass is queued at boot too.
      expect([...queue.queued.values()].map((c) => c.kind).sort()).toEqual([
        "open_pr_pass",
        "weekly_reviews",
      ]),
    );
  });

  it("GivenNoOrAWrongToken_WhenCalled_Then401AndNothingStarts", async () => {
    const { pass, runs, project } = await setup();
    expect((await pass(null)).status).toBe(401);
    expect((await pass("andy")).status).toBe(401);
    expect(await runs.listActive(project.id)).toEqual([]);
  });

  it("GivenAProjectWithTheReviewOn_WhenThePassArrives_ThenEachLiveReviewStartsOnce", async () => {
    const { pass, runs, project } = await setup();

    const res = await pass();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { results: unknown[]; next: string };
    expect(body.results).toEqual([
      {
        projectId: project.id,
        type: "architecture",
        outcome: "started",
        runId: expect.any(String),
      },
      { projectId: project.id, type: "design", outcome: "started", runId: expect.any(String) },
      // AI-590: no brief on the default branch: a not-applicable week, no task.
      expect.objectContaining({ type: "product", outcome: "not_applicable" }),
      // AI-1068: no PR merged this week: a not-applicable week, no task.
      expect.objectContaining({ type: "audit", outcome: "not_applicable" }),
    ]);
    expect(await runs.listActive(project.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ step: "architecture-review", ticketId: null }),
        expect.objectContaining({ step: "design-review", ticketId: null }),
      ]),
    );
    const again = (await (await pass()).json()) as { results: unknown[] };
    expect(again.results).toEqual([
      { projectId: project.id, type: "architecture", outcome: "in_flight" },
      { projectId: project.id, type: "design", outcome: "in_flight" },
      { projectId: project.id, type: "product", outcome: "recorded" },
      { projectId: project.id, type: "audit", outcome: "recorded" },
    ]);
  });

  it("GivenTheSwitchTurnedOffInTheApp_WhenThePassArrives_ThenNothingStarts", async () => {
    const { pass, call, runs, project } = await setup();
    const patched = await call(`/api/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        systemReviews: { architecture: false, design: false, product: false, audit: false },
      }),
    });
    expect(patched.status).toBe(200);

    expect(((await (await pass()).json()) as { results: unknown[] }).results).toEqual([]);
    expect(await runs.listActive(project.id)).toEqual([]);
  });
});

describe("dispatch after GitHub's limit resets (AI-917)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  function setup(dispatchAll = vi.fn(async () => 2)) {
    const app = new Hono<AuthEnv>();
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      dispatchAll,
    });
    const call = (token: string | null = "invoker") =>
      app.request(GITHUB_LIMIT_PATH, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, dispatchAll };
  }

  it("GivenNoOrAWrongToken_WhenCalled_Then401_AndNothingIsDispatched", async () => {
    const { call, dispatchAll } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("andy")).status).toBe(401);
    expect(dispatchAll).not.toHaveBeenCalled();
  });

  it("GivenTheInvokerToken_WhenCalled_ThenEveryProjectIsDispatched", async () => {
    const { call, dispatchAll } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ projects: 2 });
    expect(dispatchAll).toHaveBeenCalledOnce();
  });
});

describe("hourly stall check (AI-987)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function setup() {
    const queue = new InMemoryWatchdogQueue();
    const stalls = new InMemoryStallStore();
    const t = githubApp(
      {},
      {
        stalls,
        watchdog: {
          queue,
          publicUrl: PUBLIC_URL,
          invokerEmail: INVOKER,
          verifyInvokerToken: async (jwt) => {
            if (jwt !== "invoker") throw new Error("bad token");
          },
        },
      },
    );
    const project = await t.tracker.createProject({ name: "Trail", key: "TRL", repos: [REPO] });
    const check = (token: string | null = "invoker") =>
      t.call(STALL_CHECK_PATH, { method: "POST" }, token);
    return { queue, project, check };
  }

  it("GivenTheAppBoots_WhenRoutesRegister_ThenTheNextCheckIsQueued", async () => {
    const { queue } = await setup();
    await vi.waitFor(() =>
      expect([...queue.queued.values()].map((c) => c.kind)).toContain("stall_check"),
    );
  });

  it("GivenNoOrAWrongToken_WhenCalled_Then401", async () => {
    const { check } = await setup();
    expect((await check(null)).status).toBe(401);
    expect((await check("andy")).status).toBe(401);
  });

  it("GivenTheInvoker_WhenTheCheckArrives_ThenEachProjectIsReportedAndTheNextCheckQueued", async () => {
    const { check, project } = await setup();
    const res = await check();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { next: string; projects: unknown[] };
    expect(body.next).toEqual(expect.any(String));
    expect(body.projects).toEqual([{ projectId: project.id, stalls: 0, capped: false }]);
  });

  it("GivenTaskEvals_WhenTheCheckArrives_ThenTheWeeklyEvalIsAskedOnce", async () => {
    const log = vi.mocked(console.log);
    const t = githubApp(
      {},
      {
        stalls: new InMemoryStallStore(),
        taskEvals: new InMemoryTaskEvalStore(),
        watchdog: {
          queue: new InMemoryWatchdogQueue(),
          publicUrl: PUBLIC_URL,
          invokerEmail: INVOKER,
          verifyInvokerToken: async () => {},
        },
      },
    );
    log.mockClear();
    expect((await t.call(STALL_CHECK_PATH, { method: "POST" }, "invoker")).status).toBe(200);
    // The test app has no platform repo, so the ask is made and logged as not started.
    const asked = log.mock.calls.filter(([line]) => String(line).includes('"weekly-eval"'));
    expect(asked).toHaveLength(1);
  });

  it("GivenTheWeeklyAskRejects_WhenTheCheckArrives_ThenItIsAskedOnceAndStill200", async () => {
    const weeklyEval = vi.fn(async () => {
      throw new Error("boom");
    });
    const app = new Hono<AuthEnv>();
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async () => {},
      stalls: { scheduleNext: async () => "next", pass: async () => [] },
      weeklyEval,
    });
    const res = await app.request(STALL_CHECK_PATH, {
      method: "POST",
      headers: { authorization: "Bearer invoker" },
    });
    expect(res.status).toBe(200);
    expect(weeklyEval).toHaveBeenCalledOnce();
  });
});

describe("ideas review check (AI-1292)", () => {
  beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => {}));

  function setup() {
    const app = new Hono<AuthEnv>();
    const ideaReview = vi.fn(async () => ({ status: "done" }));
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      ideaReview,
    });
    const call = (token: string | null = "invoker", project = "ai") =>
      app.request(`/projects/${project}/idea-review`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, ideaReview };
  }

  it("GivenTheInvokersToken_WhenTheCheckArrives_ThenThatProjectsReviewRuns", async () => {
    const { call, ideaReview } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "done" });
    expect(ideaReview).toHaveBeenCalledWith("ai");
  });

  it("GivenNoOrAWrongToken_WhenCalled_ThenNothingRuns", async () => {
    const { call, ideaReview } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("andy")).status).toBe(401);
    expect(ideaReview).not.toHaveBeenCalled();
  });
});
