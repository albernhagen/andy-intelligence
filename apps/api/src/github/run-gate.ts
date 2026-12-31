import type { CodeHost, Project } from "@andy/contracts";
import {
  judgeRunGate,
  type OpenReviewRun,
  type RunGateDecision,
  type RunGateRequest,
} from "@andy/domain";
import { toRunGateDelivery, WebhookPayloadError } from "@andy/github";

export { RUN_GATE_EVENT } from "@andy/github";

/**
 * AI-1113 (ADR-0596): answers a `deployment_protection_rule` delivery. A job that names an
 * environment with the App as its protection rule waits for this answer; only an approval lets
 * it read that environment's secrets. The decision is `judgeRunGate`'s; this only parses,
 * checks the repo is a project's, and posts the answer. Nothing is stored.
 */

export interface RunGateResult {
  status: 200 | 202 | 400 | 500;
  body: Record<string, unknown>;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "run-gate", ...fields }));
}

/** The body as JSON, or null, which the payload parser refuses as a bad shape. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Judges one waiting run with `judgeRunGate` and posts the answer. Shared by the webhook and the
 * sweep (AI-1276). `answered` is false when nothing was posted: already answered, an unknown run,
 * or no App connection. Throws when the post fails. Adds the decision to `fields` for the log.
 */
export async function answerRunGate(
  host: CodeHost,
  request: RunGateRequest,
  fields: Record<string, unknown>,
  openReviewRun?: OpenReviewRun,
): Promise<{ decision: RunGateDecision; answered: boolean }> {
  const decision = await judgeRunGate(host, request, openReviewRun);
  Object.assign(fields, {
    runId: request.runId,
    environment: request.environment,
    approved: decision.approved,
    reason: decision.reason,
  });
  const answered = await host.answerRunGate(
    request.repo,
    request.runId,
    request.environment,
    decision.approved,
    `Andy Intelligence secrets check: ${decision.reason}`,
  );
  return { decision, answered };
}

export async function answerRunGateDelivery(
  host: CodeHost,
  repos: { projectFor(repo: string): Promise<Project | null> },
  raw: string,
  deliveryId: string,
  openReviewRun?: OpenReviewRun,
): Promise<RunGateResult> {
  let delivery;
  try {
    delivery = toRunGateDelivery(parseJson(raw));
  } catch (err) {
    if (!(err instanceof WebhookPayloadError)) throw err;
    log("WARNING", err.message, { deliveryId });
    return { status: 400, body: { error: err.message } };
  }
  if (!delivery) return { status: 202, body: { result: "ignored", reason: "action" } };
  // Not a project's repo: no answer, so the job keeps waiting and never gets the secrets.
  if (!(await repos.projectFor(delivery.repo))) {
    log("INFO", "secrets check for an unregistered repo ignored", {
      deliveryId,
      repo: delivery.repo,
    });
    return { status: 202, body: { result: "ignored", reason: "repo" } };
  }
  const fields: Record<string, unknown> = { deliveryId, repo: delivery.repo };
  let answered: boolean;
  let decision: RunGateDecision;
  try {
    ({ decision, answered } = await answerRunGate(host, delivery, fields, openReviewRun));
  } catch (err) {
    // GitHub redelivers on a 5xx answer, so a failed post is retried.
    log("WARNING", "secrets check answer failed", { ...fields, error: String(err) });
    return { status: 500, body: { error: "secrets check answer failed; redeliver to retry" } };
  }
  if (!answered) {
    // Already answered (a redelivery), an unknown run, or no App connection right now. Either way
    // nothing was posted, so the body says so rather than naming a decision.
    log("INFO", "secrets check not posted: already answered, unknown run or no connection", fields);
    return { status: 200, body: { result: "not_posted", decided: decision.approved } };
  }
  log("INFO", "secrets check answered", fields);
  return { status: 200, body: { result: decision.approved ? "approved" : "refused" } };
}
