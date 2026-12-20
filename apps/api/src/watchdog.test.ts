import {
  InMemoryConfigChangeStore,
  InMemoryEpicBreakdownStore,
  InMemoryMilestoneStore,
  InMemorySystemReviewStore,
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
    // AI-981: the boot also queues the hourly open PR pass.
    expect([...queue.queued.values()].filter((c) => c.kind !== "open_pr_pass")).toEqual([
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

describe("autopilot interview check route (AI-758)", () => {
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
    const check = (token: string | null = "invoker", milestone = "m_1") =>
      t.call(`/projects/ai/milestones/${milestone}/autopilot-check`, { method: "POST" }, token);
    return { check };
  }

  it("GivenNoOrAWrongToken_WhenCalled_Then401", async () => {
    const { check } = setup();
    expect((await check(null)).status).toBe(401);
    expect((await check("andy")).status).toBe(401);
  });

  it("GivenNoWaitingInterview_WhenTheCheckArrives_ThenNotWaiting", async () => {
    const res = await setup().check();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "not_waiting" });
  });

  it("GivenAMalformedMilestoneId_WhenCalled_Then404", async () => {
    expect((await setup().check("invoker", "a.b")).status).toBe(404);
  });

  it.each([
    ["accepted", 200],
    ["early", 503],
  ] as const)("GivenTheCheckOutcome%s_WhenItArrives_ThenStatus%s", async (outcome, status) => {
    const app = new Hono<AuthEnv>();
    const check = vi.fn(async () => outcome);
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      autopilotInterviews: { check },
    });
    const res = await app.request("/projects/ai/milestones/m1/autopilot-check", {
      method: "POST",
      headers: { authorization: "Bearer invoker" },
    });
    expect(res.status).toBe(status);
    expect(await res.json()).toEqual({ outcome });
    expect(check).toHaveBeenCalledWith("ai", "m1");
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

describe("queued milestone interview accept (AI-893)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  function setup(finish = vi.fn(async () => "accepted" as const)) {
    const app = new Hono<AuthEnv>();
    registerRunWatchdog(app, {
      runs: {} as never,
      verify: async (jwt) => {
        if (jwt !== "invoker") throw new Error("bad token");
      },
      interviewAccepts: { finish },
    });
    const call = (token: string | null = "invoker", milestone = "m_1") =>
      app.request(`/projects/ai/milestones/${milestone}/accept-finish`, {
        method: "POST",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
    return { call, finish };
  }

  it("GivenNoOrAWrongToken_WhenCalled_Then401_AndNothingRuns", async () => {
    const { call, finish } = setup();
    expect((await call(null)).status).toBe(401);
    expect((await call("andy")).status).toBe(401);
    expect(finish).not.toHaveBeenCalled();
  });

  it("GivenTheInvokerToken_WhenCalled_ThenTheAcceptFinishes", async () => {
    const { call, finish } = setup();
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "accepted" });
    expect(finish).toHaveBeenCalledWith("ai", "m_1");
  });

  it("GivenAMalformedMilestoneId_WhenCalled_Then404", async () => {
    expect((await setup().call("invoker", "a.b")).status).toBe(404);
  });

  it("GivenTheAcceptFailsPartWay_WhenCalled_ThenNot2xx_SoTheQueueDeliversItAgain", async () => {
    const { call } = setup(
      vi.fn(async () => {
        throw new Error("firestore unavailable");
      }),
    );
    expect((await call()).status).toBeGreaterThanOrEqual(500);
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
});

describe("weekly system reviews pass (AI-588)", () => {
  beforeEach(() => {
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  async function setup() {
    const queue = new InMemoryWatchdogQueue();
    const t = githubApp(
      {},
      {
        systemReviews: new InMemorySystemReviewStore(),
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
    ]);
  });

  it("GivenTheSwitchTurnedOffInTheApp_WhenThePassArrives_ThenNothingStarts", async () => {
    const { pass, call, runs, project } = await setup();
    const patched = await call(`/api/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        systemReviews: { architecture: false, design: false, product: false },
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
