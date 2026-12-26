import { z } from "zod";
import { WebhookPayloadError } from "./webhook";

/**
 * AI-1113 (ADR-0596): GitHub's `deployment_protection_rule` delivery, sent when a job names an
 * environment that has the App as a custom protection rule. Only the fields the secrets check needs are
 * kept; the PR numbers only say which PRs to read again, never what they contain.
 */
export const RUN_GATE_EVENT = "deployment_protection_rule";

export interface RunGateDelivery {
  repo: string;
  runId: string;
  environment: string;
  prNumbers: number[];
}

const PrNumbers = z
  .array(z.object({ number: z.number().int().positive() }))
  .max(100)
  .nullish();

const Payload = z.object({
  action: z.string(),
  environment: z.string().min(1).max(255),
  deployment_callback_url: z.string().max(500),
  repository: z.object({ full_name: z.string() }),
  // GitHub's docs show the list both at the top and inside `deployment`: either counts.
  pull_requests: PrNumbers,
  deployment: z.object({ pull_requests: PrNumbers }).nullish(),
});

const CALLBACK =
  /^https:\/\/api\.github\.com\/repos\/([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/actions\/runs\/([0-9]{1,20})\/deployment_protection_rule$/;

/** Null for an action other than `requested`; throws `WebhookPayloadError` on a bad shape. */
export function toRunGateDelivery(payload: unknown): RunGateDelivery | null {
  const parsed = Payload.safeParse(payload);
  if (!parsed.success) throw new WebhookPayloadError("unexpected deployment_protection_rule shape");
  const p = parsed.data;
  if (p.action !== "requested") return null;
  const [, repo, runId] = CALLBACK.exec(p.deployment_callback_url) ?? [];
  // The answer goes to the run in the callback URL, so it must be this repo's run.
  if (!repo || !runId || repo.toLowerCase() !== p.repository.full_name.toLowerCase())
    throw new WebhookPayloadError("deployment callback URL doesn't name this repo's run");
  return {
    repo: p.repository.full_name,
    runId,
    environment: p.environment,
    prNumbers: [
      ...new Set(
        [...(p.pull_requests ?? []), ...(p.deployment?.pull_requests ?? [])].map((pr) => pr.number),
      ),
    ],
  };
}
