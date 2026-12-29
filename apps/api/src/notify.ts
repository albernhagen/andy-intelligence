import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import type { EventActor } from "@andy/contracts";
import {
  EMAIL_BATCH_WINDOW_MS,
  EMAIL_DAILY_CAP,
  requireCan,
  type CriticalNotices,
  type DailyDigest,
  type DigestRunOutcome,
  type EmailNotifications,
  type NeedsYouNotices,
} from "@andy/domain";
import type { Hono } from "hono";
import { actorOf, type AuthEnv } from "./auth";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import { DigestStatusSchema } from "./notify-digest";
import { invokerTokenVerifier, type InvokerTokenVerifier } from "./watchdog";
import type { RouteModule } from "./services";

/**
 * Email for the Needs-you inbox (AI-77): the settings page's status and test send, and the
 * batching window's flush endpoint the queue calls.
 */

export const NOTIFY_FLUSH_PATH = "/notify/email/flush";
/** Verified flush calls per instance per minute, as the run watchdog (one per window is the norm; ADR-0028). */
export const NOTIFY_FLUSH_RATE_LIMIT = 30;

export const EmailStatus = z
  .object({
    /** The API key and both addresses are set; off otherwise, whatever the project setting. */
    configured: z.boolean(),
    /** AI-479: the Resend key is set but malformed (spaces, newline, no `re_`), so email is off. */
    keyInvalid: z.boolean(),
    sentToday: z.number().int().min(0),
    dailyCap: z.number().int(),
    windowMinutes: z.number().int(),
    /** AI-558: the daily digest's settings and next send; null while email is not configured. */
    digest: DigestStatusSchema.nullable(),
  })
  .openapi("EmailStatus");
export type EmailStatus = z.infer<typeof EmailStatus>;

const ErrorBody = z.object({ error: z.string() });

const statusRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/notify/email",
  responses: {
    200: {
      content: { "application/json": { schema: EmailStatus } },
      description: "Whether Needs-you email is configured, and today's count against the cap",
    },
  },
});

const testRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/notify/email/test",
  responses: {
    200: {
      content: { "application/json": { schema: z.object({ sent: z.literal(true) }) } },
      description: "A test email went out; it counts toward the daily cap",
    },
    409: {
      content: { "application/json": { schema: ErrorBody } },
      description: "Email is not configured, or today's cap is reached",
    },
    502: {
      content: { "application/json": { schema: ErrorBody } },
      description:
        "The email provider refused the send (e.g. a bad key or unverified domain); not counted",
    },
  },
});

/** Why the test send is refused when the key is malformed: what to do, not only what's wrong. */
export const EMAIL_KEY_INVALID_ERROR =
  "email is off: the Resend API key is invalid. Replace the resend-api-key secret with the bare key (starts re_, no spaces or newlines), then redeploy (runbook email-notifications.md)";

/** Status for the settings page; null `email`: not configured (or the key is invalid). */
export async function emailStatus(
  email: EmailNotifications | null,
  keyInvalid = false,
  digest: DailyDigest | null = null,
): Promise<EmailStatus> {
  return {
    configured: email !== null,
    keyInvalid: email === null && keyInvalid,
    sentToday: email ? await email.sentToday() : 0,
    dailyCap: EMAIL_DAILY_CAP,
    windowMinutes: EMAIL_BATCH_WINDOW_MS / 60_000,
    digest: digest ? await digest.status() : null,
  };
}

/**
 * Sends the test email, or says why not: the one rule for `POST /api/notify/email/test` and MCP
 * `test_email` (AI-289). It counts toward the daily cap like any email; a provider refusal gives
 * the slot back (`sendTest`). Status: 409 not configured or cap reached, 502 the provider refused.
 */
export async function sendTestEmail(
  email: EmailNotifications | null,
  by: EventActor,
  keyInvalid = false,
): Promise<{ sent: true } | { sent: false; status: 409 | 502; error: string }> {
  // Owner only (`send_test_email`), checked before anything else so a non-owner always gets the
  // same refusal; `sendTest` checks again for any other caller.
  requireCan(by, "send_test_email", null);
  if (!email) {
    const error = keyInvalid ? EMAIL_KEY_INVALID_ERROR : "email is not configured";
    return { sent: false, status: 409, error };
  }
  const outcome = await email.sendTest(by);
  if (outcome.result === "cap_reached") {
    return { sent: false, status: 409, error: `today's ${EMAIL_DAILY_CAP} emails are used` };
  }
  if (outcome.result === "failed") {
    // The provider's error names the cause (key, domain); it never holds the key itself.
    return { sent: false, status: 502, error: `test email not sent: ${outcome.error}` };
  }
  return { sent: true };
}

export function registerNotifyRoutes(
  app: OpenAPIHono<AuthEnv>,
  email: EmailNotifications | null,
  keyInvalid = false,
  digest: DailyDigest | null = null,
): void {
  app.openapi(statusRoute, async (c) => c.json(await emailStatus(email, keyInvalid, digest), 200));

  app.openapi(testRoute, async (c) => {
    const outcome = await sendTestEmail(email, actorOf(c.get("identity")), keyInvalid);
    if (outcome.sent) return c.json({ sent: true as const }, 200);
    return outcome.status === 409
      ? c.json({ error: outcome.error }, 409)
      : c.json({ error: outcome.error }, 502);
  });
}

/**
 * Public, outside /api: the queue calls it when a batching window ends, with a Google OIDC
 * token for the invoker service account (as the run watchdog). Anything else is refused. A
 * repeat call finds the window empty; an early one answers 503 so the queue retries later.
 * AI-558: each call also runs the daily digest if it is due (the digest's task is queued at its
 * time on this path; once a local day, so a repeat or early call sends nothing).
 */
export function registerNotifyFlush(
  app: Hono<AuthEnv>,
  deps: {
    email: EmailNotifications;
    verify: InvokerTokenVerifier;
    now: () => Date;
    digest?: DailyDigest | null;
    /** AI-901: the blocker sweep, run on every call (it queues the next one itself). */
    critical?: CriticalNotices | null;
    /** AI-1363: ends the push grouping windows that are due (it queues the next check itself). */
    pushes?: NeedsYouNotices | null;
  },
): void {
  const limiter = new FixedWindowLimiter(NOTIFY_FLUSH_RATE_LIMIT, 60_000, () =>
    deps.now().getTime(),
  );
  app.post(NOTIFY_FLUSH_PATH, async (c) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      await deps.verify(match[1]);
    } catch {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "email flush token rejected",
          component: "notify-email",
        }),
      );
      return c.json({ error: "unauthenticated" }, 401);
    }
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    // A digest fault never holds up the Needs-you batch below.
    const digest = deps.digest ? await runDigest(deps.digest) : null;
    // AI-901: never throws; a blocker emailed here skips the batching window below.
    const critical = deps.critical ? await deps.critical.sweep() : null;
    const outcome = await deps.email.flush();
    // AI-1363: never throws; its per-item emails for held pushes open their own window.
    if (deps.pushes) await deps.pushes.flushPushes();
    // The digest's outcome only when it ran (sent, nothing pending or failed), or is mid-send.
    const ran = digest !== null && ["sent", "nothing", "failed", "busy"].includes(digest);
    // A failed digest queues its own retry 15 minutes later, an in-flight one at its claim's
    // stale time, so neither leans on the queue's few quick retries (AI-558).
    // AI-901: an early call is retried only when the window ends within a minute (the queue
    // delivered its own flush a little early). A blocker sweep's tick lands mid-window: the
    // window's own flush is queued, so retrying would only re-run the sweep's reads.
    const retry = outcome === "early" && (await windowEndsSoon(deps.email));
    const body = ran ? { outcome, digest } : { outcome };
    return c.json(
      critical && critical !== "none" ? { ...body, critical } : body,
      retry ? 503 : 200,
    );
  });
}

/** Whether the open window ends within the queue's early-delivery slack (a read failure: yes). */
async function windowEndsSoon(email: EmailNotifications): Promise<boolean> {
  try {
    const ms = await email.msUntilWindowEnd();
    return ms === null || ms <= EARLY_SLACK_MS;
  } catch {
    return true;
  }
}

/** How early the queue may deliver a window's own flush and still be retried. */
const EARLY_SLACK_MS = 60_000;

/** The digest's run; a throw (e.g. the ledger down) is logged and counts as failed. */
async function runDigest(digest: DailyDigest): Promise<DigestRunOutcome> {
  try {
    return await digest.runIfDue();
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "ERROR",
        message: "daily digest run broke",
        component: "notify-digest",
        error: String(err),
      }),
    );
    return "failed";
  }
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerNotifyRoutes(app, s.notifyEmail ?? null, s.emailKeyInvalid, s.dailyDigest ?? null);

/** Listed in `public-routes.ts` (AI-145); needs email and the watchdog queue's invoker. */
export const publicRoutes: RouteModule = (app, s) => {
  const { notifyEmail } = s;
  const watchdog = s.deps.watchdog;
  if (!notifyEmail || !watchdog) return;
  registerNotifyFlush(app, {
    email: notifyEmail,
    verify:
      watchdog.verifyInvokerToken ??
      invokerTokenVerifier(watchdog.publicUrl, watchdog.invokerEmail),
    now: s.now,
    digest: s.dailyDigest ?? null,
    critical: s.criticalNotices,
    pushes: s.needsYouNotices,
  });
};
