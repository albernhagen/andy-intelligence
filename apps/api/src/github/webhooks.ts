import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { DeliveryId } from "@andy/contracts";
import {
  WebhookPayloadError,
  isBranchPush,
  isRecordedEvent,
  toCodeHostEvent,
  verifySignature,
  webhookRepo,
} from "@andy/github";
import type { AuthEnv } from "../auth";
import { FixedWindowLimiter } from "../mcp/rate-limit";
import { noteCaller, noteProject } from "../read-meter";
import type { RouteModule } from "../services";
import { RepoIndex } from "./repo-index";
export { REPO_INDEX_TTL_MS, RepoIndex } from "./repo-index";
import { answerRunGateDelivery, RUN_GATE_EVENT } from "./run-gate";
import { deliveryHandler } from "./webhook-delivery";
import { log, type WebhookDeps } from "./webhook-deps";
export { advancesQueueAgain } from "./webhook-merge-queue";
import { webhookDeps } from "./webhook-wiring";

/**
 * GitHub App webhook receiver (ADR-0041, ADR-0043: secret read from the connection). Order of checks: body cap → HMAC → rate cap →
 * event type → registered repo → record once by delivery ID → (pull requests, first delivery
 * only) move the linked ticket (AI-14), run the gate, store a release note on merge (AI-159). Nothing is stored before the signature checks out, and
 * only deliveries about registered repos are stored. The rate cap counts signed deliveries
 * only, so unsigned floods can't lock GitHub out. A merge into the baseline source repo
 * also gets its CLI release tag (AI-416).
 *
 * AI-1399: this file verifies and routes a delivery; the steps it runs are in
 * `webhook-delivery.ts`, each event kind's in its own `webhook-*.ts` file.
 */

export const WEBHOOK_PATH = "/webhooks/github";
/** GitHub's own cap is 25 MB; PR/check/workflow payloads are tens of KB (ADR-0028). */
export const MAX_WEBHOOK_BYTES = 1024 * 1024;
/** Signed deliveries per instance per minute (bounds Firestore work); max 2 instances (ADR-0028). */
export const WEBHOOK_RATE_LIMIT = 300;

/** A signed delivery under the rate cap, with its event name and delivery ID. */
interface Verified {
  raw: string;
  event: string;
  deliveryId: string;
}

/** `webhook <event>[.<action>]`: the name a delivery's GitHub calls count under (AI-917). */
function callerName(event: string, action: string | null | undefined): string {
  return `webhook ${event}${action ? `.${action}` : ""}`;
}

export function registerGitHubWebhook(app: Hono<AuthEnv>, deps: WebhookDeps): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(WEBHOOK_RATE_LIMIT, 60_000, () => now().getTime());
  const repos = new RepoIndex(deps.tracker, () => now().getTime());
  const handle = deliveryHandler(deps, now);

  /** Secret, signature, rate cap and delivery ID; a refusal is the response to send. */
  async function verify(c: Context<AuthEnv>): Promise<Verified | Response> {
    const secret = await deps.secret();
    if (!secret) return c.json({ error: "GitHub is not connected" }, 503);
    const raw = await c.req.text();
    if (!(await verifySignature(secret, raw, c.req.header("x-hub-signature-256")))) {
      log("WARNING", "webhook signature rejected");
      return c.json({ error: "invalid signature" }, 401);
    }
    if (!limiter.tryTake()) {
      log("WARNING", "webhook rate limit hit");
      return c.json({ error: "rate limited" }, 429);
    }

    const event = c.req.header("x-github-event") ?? "";
    const deliveryId = c.req.header("x-github-delivery") ?? "";
    if (!DeliveryId.safeParse(deliveryId).success) {
      return c.json({ error: "missing or invalid delivery id" }, 400);
    }
    return { raw, event, deliveryId };
  }

  app.post(
    WEBHOOK_PATH,
    bodyLimit({
      maxSize: MAX_WEBHOOK_BYTES,
      onError: (c) => {
        log("WARNING", "webhook body too large");
        return c.json({ error: "request body too large" }, 413);
      },
    }),
    async (c) => {
      // AI-577: the merge follow-up budgets against time spent since the delivery arrived.
      const receivedMs = Date.now();
      const verified = await verify(c);
      if (verified instanceof Response) return verified;
      const { raw, event, deliveryId } = verified;
      if (event === "ping") return c.json({ result: "pong" }, 200);
      if (event === RUN_GATE_EVENT) {
        const { status, body } = await answerRunGateDelivery(
          deps.codeHost,
          repos,
          raw,
          deliveryId,
          deps.openReviewRun,
        );
        return c.json(body, status);
      }
      if (!isRecordedEvent(event)) {
        log("INFO", "webhook event ignored", { event, deliveryId });
        return c.json({ result: "ignored", reason: "event" }, 202);
      }

      let payload: unknown;
      try {
        payload = JSON.parse(raw);
      } catch {
        return c.json({ error: "body is not JSON" }, 400);
      }
      // Only branch moves are worth a record: tag pushes and deletions are dropped.
      if (event === "push" && !isBranchPush(payload))
        return c.json({ result: "ignored", reason: "ref" }, 202);
      const repo = webhookRepo(payload);
      const project = repo ? await repos.projectFor(repo) : null;
      if (!project) {
        log("INFO", "webhook for an unregistered repo ignored", { event, deliveryId, repo });
        return c.json({ result: "ignored", reason: "repo" }, 202);
      }

      try {
        const record = toCodeHostEvent(
          { event, deliveryId, projectId: project.id, receivedAt: now().toISOString() },
          payload,
        );
        // Pushes to other branches (every agent push) aren't stored: only main moving matters.
        if (record.kind === "push" && !record.push.defaultBranch)
          return c.json({ result: "ignored", reason: "branch" }, 202);
        const result = await deps.events.record(record);
        // AI-917: GitHub calls below are counted per event and step (`github calls` lines).
        const delivery = callerName(event, record.action);
        noteCaller(delivery);
        noteProject(project.id); // AI-1060: its calls count for the repo's project.
        log("INFO", "webhook recorded", {
          event,
          action: record.action,
          deliveryId,
          repo: record.repo,
          projectId: project.id,
          result,
        });
        const synced = await handle({ record, result, project, delivery, receivedMs });
        if (!synced) {
          return c.json({ error: "update-from-main queueing failed; redeliver to retry" }, 500);
        }
        return c.json({ result }, 200);
      } catch (err) {
        if (!(err instanceof WebhookPayloadError)) throw err;
        log("WARNING", err.message, { event, deliveryId, repo });
        return c.json({ error: err.message }, 400);
      }
    },
  );
}

/** Listed in `public-routes.ts` (AI-145): GitHub signs webhooks (HMAC). Needs the GitHub App. */
export const publicRoutes: RouteModule = (app, s) => {
  const { connection } = s;
  const github = s.deps.github;
  if (!github || !connection) return;
  registerGitHubWebhook(app, webhookDeps(s, connection, github));
};
