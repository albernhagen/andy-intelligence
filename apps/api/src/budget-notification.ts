import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HostingCost } from "@andy/contracts";
import type { AuthEnv } from "./auth";
import type { RouteModule } from "./services";
import { invokerTokenVerifier, type InvokerTokenVerifier } from "./watchdog";

/**
 * Hosting cost (AI-1351, ADR-0028): the cloud billing budget publishes its status (this month's
 * cost so far, net of credits) to a Pub/Sub topic several times a day; a push subscription POSTs
 * each message to `BUDGET_NOTIFICATION_PATH` with a Google OIDC token for its own service
 * account. The cost is stored as the latest hosting report for Insights → Spend ("This month: $X
 * of $20"). The body is untrusted data: only the numbers and the month are kept, bounded.
 *
 * A message that can't be used (bad shape, not USD) is acknowledged with 204 so Pub/Sub doesn't
 * retry it; a store failure answers 500 so it does.
 */

export const BUDGET_NOTIFICATION_PATH = "/jobs/budget-notification";
/** Verified pushes per instance per hour: the budget publishes a few times a day (ADR-0028). */
export const BUDGET_NOTIFICATION_CALLS_PER_HOUR = 30;
/** A budget status message is well under 1 KB; anything this large isn't one. */
export const BUDGET_NOTIFICATION_MAX_BYTES = 16 * 1024;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "budget-notification", ...fields }));
}

/** Pub/Sub's push envelope: the message's data is base64 JSON. */
const PushEnvelope = z.object({
  message: z.object({
    data: z.string().max(BUDGET_NOTIFICATION_MAX_BYTES),
    publishTime: z.string().datetime({ offset: true }),
  }),
});

/** The budget's status message (schema version 1.0); fields we don't read are ignored. */
const BudgetStatus = z.object({
  costAmount: z.number().finite().min(0).max(1_000_000),
  budgetAmount: z.number().finite().min(0).max(1_000_000),
  costIntervalStart: z.string().datetime({ offset: true }),
  currencyCode: z.string(),
});

const toMicroUsd = (usd: number) => Math.round(usd * 1_000_000);

/** The hosting cost a push carries, or why it can't be used. Never throws. */
export function hostingCostFromPush(body: unknown): HostingCost | { unusable: string } {
  const envelope = PushEnvelope.safeParse(body);
  if (!envelope.success) return { unusable: "not a Pub/Sub push" };
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(envelope.data.message.data, "base64").toString("utf8"));
  } catch {
    return { unusable: "data is not JSON" };
  }
  const status = BudgetStatus.safeParse(data);
  if (!status.success) return { unusable: "not a budget status" };
  if (status.data.currencyCode !== "USD") return { unusable: "not in USD" };
  // The interval starts at midnight Pacific (Google's billing day), so its date names the month.
  const month = status.data.costIntervalStart.slice(0, 7);
  const cost = HostingCost.safeParse({
    month,
    costMicroUsd: toMicroUsd(status.data.costAmount),
    budgetMicroUsd: toMicroUsd(status.data.budgetAmount),
    reportedAt: new Date(envelope.data.message.publishTime).toISOString(),
  });
  return cost.success ? cost.data : { unusable: "not a budget status" };
}

export interface BudgetNotificationRouteDeps {
  record: (cost: HostingCost) => Promise<boolean>;
  verify: InvokerTokenVerifier;
  now?: () => Date;
}

/** `POST BUDGET_NOTIFICATION_PATH`: checks the push's OIDC token, then the hourly cap, then stores. */
export function registerBudgetNotification(
  app: Hono<AuthEnv>,
  deps: BudgetNotificationRouteDeps,
): void {
  const now = deps.now ?? (() => new Date());
  let hour = "";
  let calls = 0;
  const limit = bodyLimit({
    maxSize: BUDGET_NOTIFICATION_MAX_BYTES,
    onError: (c) => c.json({ error: "request body too large" }, 413),
  });
  app.post(BUDGET_NOTIFICATION_PATH, limit, async (c) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      await deps.verify(match[1]);
    } catch {
      log("WARNING", "budget notification token rejected");
      return c.json({ error: "unauthenticated" }, 401);
    }
    // After verification, so unauthenticated floods can't use up the cap.
    const thisHour = now().toISOString().slice(0, 13);
    if (thisHour !== hour) {
      hour = thisHour;
      calls = 0;
    }
    if (calls >= BUDGET_NOTIFICATION_CALLS_PER_HOUR) return c.json({ error: "rate limited" }, 429);
    calls += 1;
    const cost = hostingCostFromPush(await c.req.json().catch(() => null));
    if ("unusable" in cost) {
      log("WARNING", "budget notification ignored", { reason: cost.unusable });
      return c.body(null, 204);
    }
    try {
      await deps.record(cost);
      return c.body(null, 204);
    } catch (err) {
      log("ERROR", "hosting cost not stored", { error: String(err) });
      return c.json({ error: "not stored" }, 500);
    }
  });
}

/**
 * Listed in `public-routes.ts`: the budget topic's push subscription presents a Google OIDC token
 * for its service account (audience = PUBLIC_URL). Absent unless `budgetNotification` is set.
 */
export const publicRoutes: RouteModule = (app, s) => {
  const job = s.deps.budgetNotification;
  if (!job) return;
  registerBudgetNotification(app, {
    record: (cost) => s.globalSpendCaps.recordHostingCost(cost),
    verify: job.verifyInvokerToken ?? invokerTokenVerifier(job.publicUrl, job.invokerEmail),
    now: s.now,
  });
};
