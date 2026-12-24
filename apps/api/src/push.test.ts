import {
  InMemoryPushSender,
  InMemoryPushSubscriptionStore,
  InMemoryRunStore,
  InMemoryWorkTracker,
} from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { parseAllowList, type TokenVerifier } from "./auth";
import { ownerOnlyAccess } from "./project-access";
import { PUSH_TEST_PER_HOUR, testPushPayload, type PushDeps } from "./push";

/** AI-792: phone notifications' routes, against the in-memory store and sender. */

const verifier: TokenVerifier = {
  async verify(token) {
    const users: Record<string, string> = { andy: "andy@example.com", stranger: "x@example.com" };
    const email = users[token];
    if (!email) throw new Error("bad token");
    return { uid: token, email, emailVerified: true };
  },
};

const ENDPOINT = "https://web.push.apple.com/QGuQyavXutnMH6yWX1Fv";
const KEYS = {
  p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM",
  auth: "tBHItJI5svbpez7KI4CCXg",
};

function setup(configured = true) {
  const store = new InMemoryPushSubscriptionStore();
  const sender = new InMemoryPushSender();
  const push: PushDeps | undefined = configured
    ? { store, sender, publicKey: "PUBLIC", appUrl: "https://ai.example.com" }
    : undefined;
  const app = createApp({
    projectAccess: ownerOnlyAccess(),
    verifier,
    allowedEmails: parseAllowList("andy@example.com"),
    version: "test",
    webConfig: { firebaseApiKey: "k", firebaseAuthDomain: "d", projectId: "p" },
    tracker: new InMemoryWorkTracker(),
    runs: new InMemoryRunStore(),
    push,
  });
  const call = (method: string, path: string, token?: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        "user-agent": "iPhone Safari",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  return { store, sender, call };
}

describe("POST /api/push/subscribe", () => {
  it("GivenAndy_WhenSubscribing_ThenTheDeviceIsStoredAsHisAndATestPushGoesToIt", async () => {
    const { store, sender, call } = setup();
    const res = await call("POST", "/api/push/subscribe", "andy", {
      endpoint: ENDPOINT,
      keys: KEYS,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ test: { sent: 1, removed: 0, failed: 0 } });
    const subs = await store.listByUid("andy");
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ endpoint: ENDPOINT, userAgent: "iPhone Safari" });
    expect(subs[0]!.lastUsedAt).not.toBeNull();
    expect(sender.sent[0]!.target.endpoint).toBe(ENDPOINT);
  });

  it.each([
    [undefined, 401],
    ["stranger", 403],
  ])("GivenCaller %s_WhenSubscribing_ThenRefused %i_AndNothingStored", async (token, status) => {
    const { store, call } = setup();
    const res = await call("POST", "/api/push/subscribe", token, {
      endpoint: ENDPOINT,
      keys: KEYS,
    });
    expect(res.status).toBe(status);
    expect(await store.listByUid("andy")).toEqual([]);
    expect(await store.listByUid("stranger")).toEqual([]);
  });

  it.each([
    ["an internal host", { endpoint: "https://metadata.google.internal/x", keys: KEYS }],
    ["a look-alike host", { endpoint: "https://push.apple.com.evil.example/x", keys: KEYS }],
    ["a port", { endpoint: "https://web.push.apple.com:8443/x", keys: KEYS }],
    ["http", { endpoint: "http://web.push.apple.com/x", keys: KEYS }],
    ["bad keys", { endpoint: ENDPOINT, keys: { p256dh: "not base64url!", auth: "a" } }],
    ["no keys", { endpoint: ENDPOINT }],
    ["an owner in the body", { endpoint: ENDPOINT, keys: KEYS, uid: "someone-else" }],
  ])("GivenABodyWith %s_WhenSubscribing_Then400AndNothingStored", async (_, body) => {
    const { store, sender, call } = setup();
    const res = await call("POST", "/api/push/subscribe", "andy", body);
    expect(res.status).toBe(400);
    expect(await store.listByUid("andy")).toEqual([]);
    expect(await store.listByUid("someone-else")).toEqual([]);
    expect(sender.sent).toEqual([]);
  });

  it("GivenAnotherUsersEndpoint_WhenSubscribingWithOtherKeys_Then409AndItStaysTheirs", async () => {
    const { store, call } = setup();
    await store.save({
      uid: "other",
      endpoint: ENDPOINT,
      keys: KEYS,
      userAgent: "",
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    });
    const keys = { ...KEYS, auth: "AAAAAAAAAAAAAAAAAAAAAA" };
    const res = await call("POST", "/api/push/subscribe", "andy", { endpoint: ENDPOINT, keys });
    expect(res.status).toBe(409);
    expect(await store.listByUid("other")).toHaveLength(1);
    expect(await store.listByUid("andy")).toEqual([]);
  });

  it("GivenTheSameBrowserAfterAnotherSignIn_WhenSubscribingWithItsKeys_ThenItMovesToTheCaller", async () => {
    const { store, call } = setup();
    await store.save({
      uid: "other",
      endpoint: ENDPOINT,
      keys: KEYS,
      userAgent: "",
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    });
    const res = await call("POST", "/api/push/subscribe", "andy", {
      endpoint: ENDPOINT,
      keys: KEYS,
    });
    expect(res.status).toBe(200);
    expect(await store.listByUid("other")).toEqual([]);
  });

  it("GivenPushIsNotConfigured_WhenSubscribing_Then409AndTheStatusSaysOff", async () => {
    const { call } = setup(false);
    const res = await call("POST", "/api/push/subscribe", "andy", {
      endpoint: ENDPOINT,
      keys: KEYS,
    });
    expect(res.status).toBe(409);
    expect(await (await call("GET", "/api/push", "andy")).json()).toEqual({
      configured: false,
      publicKey: null,
      devices: 0,
    });
  });
});

describe("POST /api/push/test", () => {
  it("GivenADeadSubscription_WhenTesting_ThenItIsDeleted", async () => {
    const { store, sender, call } = setup();
    await call("POST", "/api/push/subscribe", "andy", { endpoint: ENDPOINT, keys: KEYS });
    sender.status = 410;
    const res = await call("POST", "/api/push/test", "andy");
    expect(await res.json()).toEqual({ sent: 0, removed: 1, failed: 0 });
    expect(await store.listByUid("andy")).toEqual([]);
  });

  it("GivenNoDevice_WhenTesting_Then409", async () => {
    const { call } = setup();
    expect((await call("POST", "/api/push/test", "andy")).status).toBe(409);
  });

  it("GivenTheHourlyCapIsUsed_WhenTestingAgain_Then429AndNothingSent", async () => {
    const { sender, call } = setup();
    await call("POST", "/api/push/subscribe", "andy", { endpoint: ENDPOINT, keys: KEYS });
    for (let i = 1; i < PUSH_TEST_PER_HOUR; i++) {
      expect((await call("POST", "/api/push/test", "andy")).status).toBe(200);
    }
    expect((await call("POST", "/api/push/test", "andy")).status).toBe(429);
    expect(sender.sent).toHaveLength(PUSH_TEST_PER_HOUR);
  });
});

describe("POST /api/push/unsubscribe", () => {
  it("GivenAnotherUsersEndpoint_WhenUnsubscribing_ThenItStays", async () => {
    const { store, call } = setup();
    await store.save({
      uid: "other",
      endpoint: ENDPOINT,
      keys: KEYS,
      userAgent: "",
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    });
    const res = await call("POST", "/api/push/unsubscribe", "andy", { endpoint: ENDPOINT });
    expect(await res.json()).toEqual({ removed: false });
    expect(await store.listByUid("other")).toHaveLength(1);
  });

  it("GivenAndysDevice_WhenUnsubscribing_ThenItIsDeleted", async () => {
    const { store, call } = setup();
    await call("POST", "/api/push/subscribe", "andy", { endpoint: ENDPOINT, keys: KEYS });
    const res = await call("POST", "/api/push/unsubscribe", "andy", { endpoint: ENDPOINT });
    expect(await res.json()).toEqual({ removed: true });
    expect(await store.listByUid("andy")).toEqual([]);
  });
});

describe("testPushPayload", () => {
  it("GivenTheAppUrl_WhenBuilt_ThenItIsDeclarativeWebPushWithFixedTextAndAnAbsoluteLink", () => {
    expect(JSON.parse(testPushPayload("https://ai.example.com"))).toEqual({
      web_push: 8030,
      notification: {
        title: "Andy Intelligence",
        body: "Test notification: phone notifications are on for this device.",
        navigate: "https://ai.example.com/settings/notifications",
        silent: false,
      },
    });
  });
});
