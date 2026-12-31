import { z } from "zod";
import { BillingType, Route, RunExecutor, RunStatus, RunStep, Timestamp } from "../entities";

// ── Executor (DRAFT — do not freeze until two adapters pass; ADR-0006) ───────

export const RunRequest = z.object({
  runId: z.string().min(1),
  projectRef: z.string().min(1),
  ticketRef: z.string().nullable(),
  step: RunStep,
  route: Route,
  /** From the route's Provider: which credential the run uses (ADR-0050). */
  billingType: BillingType.default("subscription"),
  /** A pay_per_use task's budget in micro-USD, for the harness to enforce (AI-248); null otherwise. */
  budgetMicroUsd: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().default(null),
  instructions: z.string().min(1),
  callbackUrl: z.url().nullable(),
});
export type RunRequest = z.input<typeof RunRequest>;

export const RunHandle = z.object({
  runId: z.string().min(1),
  externalId: z.string().min(1),
  url: z.url().nullable(),
  /** What the run must prove to be on callback; null for executors that don't call back. */
  executor: RunExecutor.nullable().default(null),
});
export type RunHandle = z.infer<typeof RunHandle>;

export const RunReport = z.object({
  runId: z.string().min(1),
  status: RunStatus,
  summary: z.string().nullable(),
  pullRequestUrl: z.url().nullable(),
  tokensIn: z.number().int().nonnegative().nullable(),
  tokensOut: z.number().int().nonnegative().nullable(),
  costUsd: z.number().nonnegative().nullable(),
  costIsEstimate: z.boolean(),
});
export type RunReport = z.infer<typeof RunReport>;

/**
 * AI-1495: where a run's agent job stands. `queued`: it (or the job before it) waits for a machine.
 * `started`: it runs, or it is over. `pending`: neither, e.g. the job before it still runs, or it
 * waits for an approval.
 */
export const AgentJob = z.object({
  state: z.enum(["queued", "started", "pending"]),
  /** When it was queued, if the host says; null otherwise. */
  queuedSince: Timestamp.nullable(),
});
export type AgentJob = z.infer<typeof AgentJob>;

export interface Executor {
  /** Idempotent by run ID while that run goes; once it is cancelled, a start is a new one. */
  start(req: RunRequest): Promise<RunHandle>;
  status(handle: RunHandle): Promise<RunReport>;
  /** Whether the agent's own job has started (AI-1495). Throws when the host can't be read. */
  agentJob(handle: RunHandle): Promise<AgentJob>;
  cancel(handle: RunHandle): Promise<void>;
}
