import { InMemoryAlertTicketLedger, InMemoryWorkTracker, type Project } from "@andy/contracts";
import { AlertTickets, TicketService } from "@andy/domain";
import { Hono } from "hono";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTPayload } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALERT_PUSH_PATH,
  ALERT_PUSH_RATE_LIMIT,
  alertTokenVerifier,
  projectForAlertIdentity,
  registerAlertPush,
} from "./alert-tickets";
import type { AuthEnv } from "./auth";

const AUDIENCE = `https://ai.example.com${ALERT_PUSH_PATH}`;
const IDENTITY = "alerts-push@medi-prod.iam.gserviceaccount.com";

async function keys() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const verify = alertTokenVerifier(AUDIENCE, createLocalJWKSet({ keys: [jwk] }));
  const sign = (
    claims: JWTPayload,
    { aud = AUDIENCE, exp = "5m" }: { aud?: string; exp?: string | number } = {},
  ) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://accounts.google.com")
      .setAudience(aud)
      .setIssuedAt(Math.floor(Date.now() / 1000) - 600)
      .setExpirationTime(exp)
      .sign(privateKey);
  return { verify, sign };
}

const incident = (state = "open", policy = "api 5xx") => ({
  incident: {
    incident_id: "0.abc",
    policy_name: policy,
    condition_name: "5xx ratio",
    state,
    started_at: 1_798_000_000,
    url: "https://console.cloud.google.com/monitoring/alerting/incidents/0.abc",
    resource: { type: "cloud_run_revision", labels: { service_name: "api" } },
  },
});
const push = (data: unknown) => ({
  message: { data: Buffer.from(JSON.stringify(data)).toString("base64"), messageId: "1" },
  subscription: "projects/medi-prod/subscriptions/alerts",
});

describe("alert push endpoint", () => {
  let tracker: InMemoryWorkTracker;
  let project: Project;
  let post: (body: unknown, token?: string | null) => Promise<Response>;
  let sign: Awaited<ReturnType<typeof keys>>["sign"];
  const who = { email: IDENTITY, email_verified: true };

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const now = () => new Date("2026-12-29T10:00:00.000Z");
    tracker = new InMemoryWorkTracker(now);
    project = await tracker.createProject({ name: "Medi", key: "MEDI", repos: ["acme/medi"] });
    project = await tracker.updateProject(project.id, { alertIdentity: IDENTITY });
    const k = await keys();
    sign = k.sign;
    const app = new Hono<AuthEnv>();
    registerAlertPush(app, {
      verify: k.verify,
      tracker,
      alerts: new AlertTickets({
        ledger: new InMemoryAlertTicketLedger(),
        tracker,
        tickets: new TicketService(tracker, null, null, now),
        deployments: null,
        now,
      }),
      now,
    });
    const token = await sign(who);
    post = async (body, t = token) =>
      app.request(ALERT_PUSH_PATH, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(t === null ? {} : { authorization: `Bearer ${t}` }),
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
  });

  const tickets = () => tracker.listTickets(project.id);

  it("GivenAValidPushFromTheProjectsIdentity_WhenPosted_ThenOneBugTicketInUpNext", async () => {
    const res = await post(push(incident()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ outcome: "created" });
    const list = await tickets();
    expect(list).toHaveLength(1);
    expect(list[0]?.upNextRank).not.toBeNull();
    expect(list[0]?.type).toBe("bug");
  });

  it("GivenABadToken_WhenPosted_ThenRefusedAndNothingCreated", async () => {
    const bad = [
      null,
      "not-a-jwt",
      await sign(who, { exp: Math.floor(Date.now() / 1000) - 60 }),
      await sign(who, { aud: "https://ai.example.com" }),
      await sign({ ...who, email_verified: false }),
    ];
    for (const t of bad) expect((await post(push(incident()), t)).status).toBe(401);
    expect(await tickets()).toHaveLength(0);
  });

  it("GivenAnEmailNoProjectHas_WhenPosted_ThenForbiddenAndNothingCreated", async () => {
    const other = await sign({ ...who, email: "x-push@other-proj.iam.gserviceaccount.com" });
    expect((await post(push(incident()), other)).status).toBe(403);
    expect(await tickets()).toHaveLength(0);
  });

  it("GivenTheOwnerTurnedTheAlertIdentityOff_WhenPosted_ThenForbidden", async () => {
    await tracker.updateProject(project.id, { alertIdentity: "off" });
    expect((await post(push(incident()))).status).toBe(403);
    expect(await tickets()).toHaveLength(0);
  });

  it("GivenNoStoredIdentityAndAProdProject_WhenTheDefaultAccountPosts_ThenOneTicket", async () => {
    await tracker.updateProject(project.id, { alertIdentity: null });
    // No patch writes gcpProdProjectId yet, so the stored project gets it through the list.
    const list = tracker.listProjects.bind(tracker);
    vi.spyOn(tracker, "listProjects").mockImplementation(async () =>
      (await list()).map((p) =>
        p.id === project.id ? { ...p, gcpProdProjectId: "medi-prod" } : p,
      ),
    );
    const fallback = await sign({
      ...who,
      email: "ai-alerts-push@medi-prod.iam.gserviceaccount.com",
    });
    const res = await post(push(incident()), fallback);
    expect(res.status).toBe(200);
    expect(await tickets()).toHaveLength(1);
    expect((await post(push(incident()))).status).toBe(403);
  });

  it("GivenTwoProjectsWithTheSameIdentity_WhenPosted_ThenForbidden", async () => {
    const second = await tracker.createProject({ name: "Other", key: "OTH", repos: [] });
    await tracker.updateProject(second.id, { alertIdentity: IDENTITY });
    expect((await post(push(incident()))).status).toBe(403);
  });

  it("GivenAnInvalidPayload_WhenPosted_ThenRefusedAndNothingCreated", async () => {
    for (const body of [
      "not json",
      { message: {} },
      { message: { data: "!!!" } },
      push({ incident: { state: "open" } }),
      push({ incident: { policy_name: "p", state: "maybe" } }),
      { message: { data: Buffer.from("not json").toString("base64") } },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(await tickets()).toHaveLength(0);
  });

  it("GivenABodyOverTheCap_WhenPosted_ThenRefusedBeforeAnyRead", async () => {
    const listProjects = vi.spyOn(tracker, "listProjects");
    const res = await post(push({ ...incident(), pad: "x".repeat(40_000) }));
    expect(res.status).toBe(413);
    expect(listProjects).not.toHaveBeenCalled();
  });

  it("GivenTheRateLimitIsUsed_WhenPosted_ThenRefusedBeforeAnyRead", async () => {
    for (let i = 0; i < ALERT_PUSH_RATE_LIMIT; i += 1) await post(push(incident("closed")));
    const listProjects = vi.spyOn(tracker, "listProjects");
    expect((await post(push(incident()))).status).toBe(429);
    expect(listProjects).not.toHaveBeenCalled();
    expect(await tickets()).toHaveLength(0);
  });

  it("GivenAStrangerUsedItsRateLimit_WhenTheProjectsIdentityPosts_ThenNotRateLimited", async () => {
    const stranger = await sign({ ...who, email: "x-push@other-proj.iam.gserviceaccount.com" });
    for (let i = 0; i < ALERT_PUSH_RATE_LIMIT; i += 1) {
      expect((await post(push(incident()), stranger)).status).toBe(403);
    }
    expect((await post(push(incident()), stranger)).status).toBe(429);
    expect((await post(push(incident()))).status).toBe(200);
    expect(await tickets()).toHaveLength(1);
  });

  it("GivenAnotherDeliveryIsOpeningTheTicket_WhenPosted_Then503SoPubSubRedelivers", async () => {
    const app = new Hono<AuthEnv>();
    registerAlertPush(app, {
      verify: async () => IDENTITY,
      tracker,
      alerts: { received: async () => "busy" },
    });
    const res = await app.request(ALERT_PUSH_PATH, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer t" },
      body: JSON.stringify(push(incident())),
    });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ outcome: "busy" });
  });

  it("GivenARepeatAndAClose_WhenPosted_ThenCommentsOnTheOneTicket", async () => {
    await post(push(incident()));
    expect(await (await post(push(incident()))).json()).toEqual({ outcome: "commented" });
    expect(await (await post(push(incident("CLOSED")))).json()).toEqual({ outcome: "commented" });
    const list = await tickets();
    expect(list).toHaveLength(1);
    expect(list[0]?.stage).toBe("backlog");
  });

  it("GivenTwoDeliveriesAtOnce_WhenPosted_ThenOneTicket", async () => {
    await Promise.all([post(push(incident())), post(push(incident()))]);
    expect(await tickets()).toHaveLength(1);
  });
});

describe("projectForAlertIdentity", () => {
  const DEFAULT = "ai-alerts-push@medi-prod.iam.gserviceaccount.com";
  const base = (over: Partial<Project>): Project =>
    ({
      id: "medi",
      enabled: true,
      alertIdentity: null,
      gcpProdProjectId: null,
      ...over,
    }) as Project;

  it("GivenNeverSetAndAProdProject_WhenMatched_ThenTheDefaultIdentityFindsIt", () => {
    const p = base({ gcpProdProjectId: "medi-prod" });
    expect(projectForAlertIdentity([p], DEFAULT)).toBe(p);
  });

  it("GivenTurnedOff_WhenMatched_ThenTheDefaultIdentityIsRefused", () => {
    const p = base({ gcpProdProjectId: "medi-prod", alertIdentity: "off" });
    expect(projectForAlertIdentity([p], DEFAULT)).toBeNull();
  });

  it("GivenAnOwnIdentity_WhenMatched_ThenOnlyItFindsTheProject", () => {
    const p = base({ gcpProdProjectId: "medi-prod", alertIdentity: IDENTITY });
    expect(projectForAlertIdentity([p], IDENTITY)).toBe(p);
    expect(projectForAlertIdentity([p], DEFAULT)).toBeNull();
  });

  it("GivenTwoProjectsWithTheSameDefault_WhenMatched_ThenNeither", () => {
    const a = base({ gcpProdProjectId: "medi-prod" });
    const b = base({ id: "other", gcpProdProjectId: "medi-prod" });
    expect(projectForAlertIdentity([a, b], DEFAULT)).toBeNull();
  });

  it("GivenADisabledProject_WhenMatched_ThenNone", () => {
    const p = base({ gcpProdProjectId: "medi-prod", enabled: false });
    expect(projectForAlertIdentity([p], DEFAULT)).toBeNull();
  });
});
