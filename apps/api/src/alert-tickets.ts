import {
  ALERT_PUSH_MAX_BYTES,
  AlertIncident,
  AlertPush,
  type Project,
  type WorkTracker,
} from "@andy/contracts";
import { AlertTickets, alertIdentityInUse, type AlertOutcome } from "@andy/domain";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { AuthEnv } from "./auth";
import { KeyedWindowLimiter } from "./mcp/rate-limit";
import type { RouteModule } from "./services";
import { GOOGLE_ISSUERS } from "./watchdog";

/**
 * Production alerts to tickets (AI-1347, ADR-0657). A managed project's alert policy notifies a
 * Pub/Sub topic; its push subscription posts each incident here with a Google ID token for the
 * subscription's service account (audience: this route's URL). That email must be exactly one
 * enabled project's alert identity in use (AI-1375: the owner's own, else the default for its prod
 * GCP project, never one turned off); anything else is refused before any project is touched.
 * `AlertTickets` then opens, comments on, or leaves the policy's bug ticket in Up next.
 */

export const ALERT_PUSH_PATH = "/alerts/incidents";
/** Verified pushes per caller email per instance per minute (max 2 instances; ADR-0028). */
export const ALERT_PUSH_RATE_LIMIT = 30;
/** Caller emails whose counts each instance keeps; a new one drops the oldest. */
const ALERT_PUSH_KEPT_CALLERS = 100;
const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";

/** The verified service account email of a Google ID token for `audience`; throws otherwise. */
export type AlertTokenVerifier = (jwt: string) => Promise<string>;

export function alertTokenVerifier(
  audience: string,
  /** Test seam: a local key set instead of Google's. */
  jwks: JWTVerifyGetKey = createRemoteJWKSet(new URL(GOOGLE_JWKS)),
): AlertTokenVerifier {
  return async (jwt) => {
    const { payload } = await jwtVerify(jwt, jwks, { issuer: GOOGLE_ISSUERS, audience });
    if (typeof payload.email !== "string" || payload.email_verified !== true) {
      throw new Error("token has no verified email");
    }
    return payload.email.toLowerCase();
  };
}

/** The one enabled project whose alert identity in use is `email`; null for none or more than one. */
export function projectForAlertIdentity(
  projects: readonly Project[],
  email: string,
): Project | null {
  const matches = projects.filter((p) => p.enabled && alertIdentityInUse(p) === email);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

/** The push's incident, or null when the envelope or its data fails validation. */
export function decodeAlertPush(body: unknown): AlertIncident | null {
  const push = AlertPush.safeParse(body);
  if (!push.success) return null;
  try {
    const json: unknown = JSON.parse(
      Buffer.from(push.data.message.data, "base64").toString("utf8"),
    );
    const incident = AlertIncident.safeParse(json);
    return incident.success ? incident.data : null;
  } catch {
    return null;
  }
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "alert-push", ...fields }));
}

export interface AlertPushDeps {
  verify: AlertTokenVerifier;
  tracker: Pick<WorkTracker, "listProjects">;
  alerts: Pick<AlertTickets, "received">;
  now?: () => Date;
}

export function registerAlertPush(app: Hono<AuthEnv>, deps: AlertPushDeps): void {
  const now = deps.now ?? (() => new Date());
  // Keyed by the verified email: any Google service account can mint a token for this audience,
  // so one shared count would let a stranger's calls starve a project's real pushes.
  const limiter = new KeyedWindowLimiter(
    ALERT_PUSH_RATE_LIMIT,
    60_000,
    ALERT_PUSH_KEPT_CALLERS,
    () => now().getTime(),
  );
  const limit = bodyLimit({
    maxSize: ALERT_PUSH_MAX_BYTES,
    onError: (c) => c.json({ error: "request body too large" }, 413),
  });

  app.post(ALERT_PUSH_PATH, limit, async (c) => {
    const jwt = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    let email: string;
    try {
      if (!jwt) throw new Error("no bearer token");
      email = await deps.verify(jwt);
    } catch {
      log("WARNING", "alert push token rejected");
      return c.json({ error: "unauthenticated" }, 401);
    }
    // After verification, so unauthenticated floods can't use up the cap.
    if (!limiter.tryTake(email)) return c.json({ error: "rate limited" }, 429);
    const incident = decodeAlertPush(await c.req.json().catch(() => null));
    if (!incident) return c.json({ error: "invalid request" }, 400);
    const project = projectForAlertIdentity(await deps.tracker.listProjects(), email);
    if (!project) {
      log("WARNING", "alert push from no project's alert identity");
      return c.json({ error: "forbidden" }, 403);
    }
    const outcome: AlertOutcome = await deps.alerts.received(project, incident);
    // Busy: another delivery is opening this policy's ticket. 503 makes Pub/Sub redeliver, so the
    // incident still lands (as a comment) if that create fails.
    if (outcome === "busy") return c.json({ outcome }, 503);
    return c.json({ outcome }, 200);
  });
}

/** Listed in `public-routes.ts` (AI-145): Pub/Sub push presents a Google ID token. */
export const publicRoutes: RouteModule = (app, s) => {
  const cfg = s.deps.alertTickets;
  if (!cfg) return;
  registerAlertPush(app, {
    verify: cfg.verifyAlertToken ?? alertTokenVerifier(`${cfg.publicUrl}${ALERT_PUSH_PATH}`),
    tracker: s.deps.tracker,
    alerts: new AlertTickets({
      ledger: cfg.ledger,
      tracker: s.tracker,
      tickets: s.service,
      deployments: s.deps.deployments ?? null,
      now: s.now,
    }),
    now: s.now,
  });
};
