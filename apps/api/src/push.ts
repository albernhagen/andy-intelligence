import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  isPushServiceEndpoint,
  PushSubscription,
  type PushSender,
  type PushSubscriptionStore,
} from "@andy/contracts";
import type { AuthEnv } from "./auth";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import type { RouteModule } from "./services";

/**
 * Phone notifications, slice 1 (AI-792, ADR-0052): Settings → Notifications turns Web Push on
 * for this device, and sends a test push. Needs-you pushes are slice 2 (AI-793, `push-notices.ts`).
 * Off until the VAPID keys are set (runbook push-notifications.md): then the status says so and
 * subscribe and test answer 409.
 */

export interface PushDeps {
  sender: PushSender;
  store: PushSubscriptionStore;
  /** The VAPID public key, base64url; the browser needs it to subscribe. */
  publicKey: string;
  /** The app's public URL, for the notification's link. */
  appUrl: string;
  now?: () => Date;
}

/** Test pushes per user per instance per hour (ADR-0028), on top of the sender's 60-an-hour cap. */
export const PUSH_TEST_PER_HOUR = 5;
/** Device label cap; the store allows 200. */
const USER_AGENT_MAX = 200;
/** Where a tap on the test push lands. */
export const PUSH_TEST_PATH = "/settings/notifications";

const ErrorBody = z.object({ error: z.string() });

export const PushStatus = z
  .object({
    /** The VAPID keys are set, so this device can subscribe. */
    configured: z.boolean(),
    /** Null while not configured. */
    publicKey: z.string().nullable(),
    /** Devices subscribed for the signed-in user. */
    devices: z.number().int().min(0),
  })
  .openapi("PushStatus");

/** What the browser's `PushSubscription.toJSON()` gives; the owner comes from the session. */
export const PushSubscribeBody = z
  .object({
    endpoint: PushSubscription.shape.endpoint,
    keys: PushSubscription.shape.keys,
  })
  .strict()
  .openapi("PushSubscribeBody");

const PushUnsubscribeBody = z
  .object({ endpoint: PushSubscription.shape.endpoint })
  .strict()
  .openapi("PushUnsubscribeBody");

const TestResult = z
  .object({
    /** Devices the push service accepted the test for. */
    sent: z.number().int().min(0),
    /** Devices whose subscription had ended (404/410) and was deleted. */
    removed: z.number().int().min(0),
    /** Devices that failed for another reason (capped, refused, timed out). */
    failed: z.number().int().min(0),
  })
  .openapi("PushTestResult");
export type PushTestResult = z.infer<typeof TestResult>;

const NOT_CONFIGURED =
  "phone notifications are not configured: add the VAPID keys (runbook push-notifications.md)";

const statusRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/push",
  responses: {
    200: {
      content: { "application/json": { schema: PushStatus } },
      description: "Whether push is configured, its public key, and your device count",
    },
  },
});

const subscribeRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/push/subscribe",
  request: {
    body: { content: { "application/json": { schema: PushSubscribeBody } }, required: true },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ test: TestResult }) } },
      description: "This device is subscribed; a test push was sent to it",
    },
    400: {
      content: { "application/json": { schema: ErrorBody } },
      description: "Malformed body, or the endpoint is not on a browser push service",
    },
    409: {
      content: { "application/json": { schema: ErrorBody } },
      description: "Push is not configured, or another user holds this endpoint with other keys",
    },
    429: {
      content: { "application/json": { schema: ErrorBody } },
      description: "Subscribed, but this hour's test pushes are used",
    },
  },
});

const unsubscribeRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/push/unsubscribe",
  request: {
    body: { content: { "application/json": { schema: PushUnsubscribeBody } }, required: true },
  },
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ removed: z.boolean() }) } },
      description: "This device's subscription is deleted (false: you held none for it)",
    },
  },
});

const testRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/push/test",
  responses: {
    200: {
      content: { "application/json": { schema: TestResult } },
      description: "A test push went to each of your devices",
    },
    409: {
      content: { "application/json": { schema: ErrorBody } },
      description: "Push is not configured, or you have no device subscribed",
    },
    429: {
      content: { "application/json": { schema: ErrorBody } },
      description: "This hour's test pushes are used",
    },
  },
});

/**
 * The test notice in Declarative Web Push form (WebKit; `web_push: 8030`): Safari shows it
 * without waking the service worker. Other browsers hand it to `sw.js`, which reads the same
 * `notification` fields. Fixed text only: agent-written text never goes into a push (ADR-0052).
 */
export function testPushPayload(appUrl: string): string {
  return JSON.stringify({
    web_push: 8030,
    notification: {
      title: "Andy Intelligence",
      body: "Test notification: phone notifications are on for this device.",
      navigate: new URL(PUSH_TEST_PATH, appUrl).href,
      silent: false,
    },
  });
}

const sameKeys = (a: { p256dh: string; auth: string }, b: { p256dh: string; auth: string }) =>
  a.p256dh === b.p256dh && a.auth === b.auth;

/** Per-user hourly limiters for the test push; one entry per user who sent one. */
class TestLimits {
  private readonly byUid = new Map<string, FixedWindowLimiter>();
  constructor(private readonly now: () => number) {}

  tryTake(uid: string): boolean {
    let limiter = this.byUid.get(uid);
    if (!limiter) {
      limiter = new FixedWindowLimiter(PUSH_TEST_PER_HOUR, 3_600_000, this.now);
      this.byUid.set(uid, limiter);
    }
    return limiter.tryTake();
  }
}

/**
 * Sends the test push to each of `uid`'s devices (or only `endpoint`'s). A dead subscription
 * (404/410) is deleted; a sent one records its last use.
 */
export async function sendTestPush(
  push: PushDeps,
  uid: string,
  endpoint?: string,
): Promise<PushTestResult> {
  const now = push.now ?? (() => new Date());
  const subs = (await push.store.listByUid(uid)).filter(
    (s) => endpoint === undefined || s.endpoint === endpoint,
  );
  const payload = testPushPayload(push.appUrl);
  const result: PushTestResult = { sent: 0, removed: 0, failed: 0 };
  for (const sub of subs) {
    const outcome = await push.sender.send(sub, { payload, urgency: "normal", ttlSeconds: 600 });
    if (outcome.outcome === "sent") {
      result.sent++;
      await push.store.save({ ...sub, lastUsedAt: now().toISOString() });
    } else if (outcome.outcome === "gone") {
      result.removed++;
      await push.store.deleteByEndpoint(sub.endpoint);
    } else {
      result.failed++;
    }
  }
  return result;
}

export function registerPushRoutes(app: OpenAPIHono<AuthEnv>, push: PushDeps | null): void {
  const now = push?.now ?? (() => new Date());
  const limits = new TestLimits(() => now().getTime());

  app.openapi(statusRoute, async (c) => {
    if (!push) return c.json({ configured: false, publicKey: null, devices: 0 }, 200);
    const devices = (await push.store.listByUid(c.get("identity").uid)).length;
    return c.json({ configured: true, publicKey: push.publicKey, devices }, 200);
  });

  app.openapi(subscribeRoute, async (c) => {
    if (!push) return c.json({ error: NOT_CONFIGURED }, 409);
    const body = c.req.valid("json");
    // Client-chosen URL: only a browser push service, never anything the API could be aimed at.
    if (!isPushServiceEndpoint(body.endpoint)) {
      return c.json({ error: "endpoint is not a browser push service" }, 400);
    }
    // The owner is the session's user, never the body (R-AI-177).
    const uid = c.get("identity").uid;
    const parsed = PushSubscription.safeParse({
      uid,
      endpoint: body.endpoint,
      keys: body.keys,
      userAgent: (c.req.header("user-agent") ?? "").slice(0, USER_AGENT_MAX),
      createdAt: now().toISOString(),
      lastUsedAt: null,
    });
    if (!parsed.success) return c.json({ error: "invalid subscription" }, 400);
    // Another user's endpoint moves only with its keys too: the same browser re-subscribing
    // after a different sign-in. Knowing someone's endpoint alone can't take it over.
    const held = await push.store.getByEndpoint(body.endpoint);
    if (held && held.uid !== uid && !sameKeys(held.keys, body.keys)) {
      return c.json({ error: "this endpoint belongs to another device registration" }, 409);
    }
    await push.store.save(parsed.data);
    if (!limits.tryTake(uid)) {
      return c.json(
        { error: `subscribed; this hour's ${PUSH_TEST_PER_HOUR} test pushes are used` },
        429,
      );
    }
    return c.json({ test: await sendTestPush(push, uid, body.endpoint) }, 200);
  });

  app.openapi(unsubscribeRoute, async (c) => {
    const { endpoint } = c.req.valid("json");
    if (!push) return c.json({ removed: false }, 200);
    // Only the caller's own device: `deleteByEndpoint` alone would delete anyone's.
    const own = await push.store.listByUid(c.get("identity").uid);
    const removed = own.some((s) => s.endpoint === endpoint)
      ? await push.store.deleteByEndpoint(endpoint)
      : false;
    return c.json({ removed }, 200);
  });

  app.openapi(testRoute, async (c) => {
    if (!push) return c.json({ error: NOT_CONFIGURED }, 409);
    const uid = c.get("identity").uid;
    if ((await push.store.listByUid(uid)).length === 0) {
      return c.json({ error: "no device is subscribed: turn on notifications first" }, 409);
    }
    if (!limits.tryTake(uid)) {
      return c.json({ error: `this hour's ${PUSH_TEST_PER_HOUR} test pushes are used` }, 429);
    }
    return c.json(await sendTestPush(push, uid), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerPushRoutes(app, s.deps.push ?? null);
