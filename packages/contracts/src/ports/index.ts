import { z } from "zod";
import type { ProviderKey, QuotaReading, Urgency } from "../entities";
import {
  Timestamp,
  type CodeHostConnection,
  type CodeHostEvent,
  type QuotaClear,
  type QuotaDiscard,
  type QuotaWindow,
} from "../entities";

/**
 * Ports (ARCHITECTURE §6). Adapters implement these; the domain only sees these types.
 * WorkTracker, RunStore, WatchdogQueue, Executor, QuotaSource, OAuthGrantStore, CodeHost, CodeEventLog and
 * CodeHostConnectionStore have fakes + contract suites (see ../testing).
 * The rest are plain interfaces until a second adapter exists (ADR-0012).
 * Each larger port lives in its own sibling module (`work-tracker.ts`, `run-store.ts`,
 * `executor.ts`, `watchdog-queue.ts`, `code-host.ts`, ...), re-exported through `exports.gen.ts`.
 * A sibling imports another sibling directly, never this file, so the folder has no import cycle.
 */

// ── QuotaSource ──────────────────────────────────────────────────────────────

export interface QuotaSource {
  /** Latest reading per window for the provider; empty when unknown. */
  latest(provider: ProviderKey): Promise<QuotaReading[]>;
}

export interface QuotaStore extends QuotaSource {
  /** Replaces the stored reading for each reading's provider and window. */
  save(readings: QuotaReading[]): Promise<void>;
  /**
   * Andy's clear (AI-74), atomically: marks each named reading discarded and records a clear for
   * it, but only while it is still the stored reading for its window (same `takenAt`) and not
   * already discarded. Returns the clears made; empty when none applied, e.g. a second clear.
   */
  discard(
    provider: ProviderKey,
    readings: { window: QuotaWindow; takenAt: string }[],
    by: QuotaDiscard,
  ): Promise<QuotaClear[]>;
  /** Clears made at or after `since` (ISO), newest first, at most `limit`. */
  clearsSince(provider: ProviderKey, since: string, limit: number): Promise<QuotaClear[]>;
}

/** A clear's id: one per reading, so a reading can be cleared at most once (AI-74). */
export function quotaClearId(provider: ProviderKey, window: QuotaWindow, takenAt: string): string {
  return `${provider}_${window}_${takenAt}`;
}

// ── OAuthGrantStore ──────────────────────────────────────────────────────────
// Short-lived credentials issued by the MCP OAuth server (ADR-0039: MCP OAuth facade):
// authorization codes, access tokens and refresh tokens. Callers key each grant by a hash
// of the token, so the store never holds a usable credential.

export const OAuthGrantKind = z.enum(["code", "access", "refresh"]);
export type OAuthGrantKind = z.infer<typeof OAuthGrantKind>;

export const OAuthGrant = z.object({
  kind: OAuthGrantKind,
  /** The OAuth client (a client ID metadata document URL). */
  clientId: z.string().min(1),
  /** Who approved the grant; re-checked against the allow-list on every use. */
  email: z.string().min(1),
  uid: z.string().min(1),
  /** The protected resource (MCP endpoint URL) the grant is for. */
  resource: z.url(),
  scope: z.string(),
  /** Code only: the redirect URI and PKCE S256 challenge it was issued for. */
  redirectUri: z.string().nullable(),
  codeChallenge: z.string().nullable(),
  expiresAt: Timestamp,
});
export type OAuthGrant = z.infer<typeof OAuthGrant>;

export interface OAuthGrantStore {
  put(key: string, grant: OAuthGrant): Promise<void>;
  /** The grant, or null when missing or expired. */
  get(key: string): Promise<OAuthGrant | null>;
  /**
   * Removes and returns the grant atomically (null when missing or expired), so codes are
   * single-use even under concurrent requests.
   */
  take(key: string): Promise<OAuthGrant | null>;
}

// ── CodeHostConnectionStore ──────────────────────────────────────────────────
// The one connection to our App (ADR-0043). Saved once by the setup flow; read by everything
// that talks to the code host.

export interface CodeHostConnectionStore {
  get(): Promise<CodeHostConnection | null>;
  /** Saves the first connection; "exists" (and nothing written) when one is already saved. */
  save(connection: CodeHostConnection): Promise<"saved" | "exists">;
}

// ── CodeEventLog ─────────────────────────────────────────────────────────────
// Webhook deliveries from the code host, recorded once each (ADR-0041). Later slices react to
// them (Run completion, PR outcome).

export type RecordResult = "recorded" | "duplicate";

export interface CodeEventLog {
  /**
   * Stores the event under its delivery ID, atomically. A delivery ID seen before is a no-op
   * that returns "duplicate" and leaves the first record unchanged (replays, redeliveries).
   */
  record(event: CodeHostEvent): Promise<RecordResult>;
  get(deliveryId: string): Promise<CodeHostEvent | null>;
}

// ── Plain interfaces (no contract suite yet) ─────────────────────────────────

export interface Notice {
  title: string;
  body: string;
  urgency: z.infer<typeof Urgency>;
  link?: string;
}

export interface Notifier {
  notify(notice: Notice): Promise<void>;
}

export interface Deployer {
  promote(projectRef: string, imageDigest: string): Promise<{ releaseRef: string }>;
  rollback(projectRef: string, releaseRef: string): Promise<void>;
}

// ── Evaluator ────────────────────────────────────────────────────────────────
// Agent evals (M1.17: Agent evals v1, ADR-0040, ADR-0086): each case is an input plus
// deterministic checks on the agent's structured output. Thresholds live with the caller.

/** One case's outcome. `failures` are fixed evaluator messages, never model text. */
export const EvalCaseResult = z
  .object({
    caseId: z.string().min(1),
    /** `ran`: checks applied. `error`: no usable output. `skipped`: the run stopped first (quota). */
    status: z.enum(["ran", "error", "skipped"]),
    /** True only when the case ran and every check passed. */
    passed: z.boolean(),
    /** Input tokens of the agent's first model request (its loaded context); null when unknown. */
    inputTokens: z.number().int().nonnegative().nullable(),
    failures: z.array(z.string()),
  })
  .refine((r) => r.passed === (r.status === "ran" && r.failures.length === 0), {
    message: "passed means ran with no failures",
  });
export type EvalCaseResult = z.infer<typeof EvalCaseResult>;

export interface EvalSuiteRun {
  suite: string;
  /** One result per requested case, in request order. */
  cases: EvalCaseResult[];
  /** Highest subscription quota used (%) any case reported; null: none did; absent: not read. */
  quotaPct?: number | null;
}

export interface EvalRunOptions {
  caseIds: string[];
  /** Hard cap (ADR-0028): more cases than this is refused before anything runs. */
  maxCases: number;
}

export class EvalCapError extends Error {
  override readonly name = "EvalCapError";
}

export interface Evaluator {
  score(suite: string, model: string): Promise<{ score: number; details?: unknown }>;
  /** Runs each case once (no retries). Rejects with EvalCapError above `maxCases`. */
  runSuite(suite: string, options: EvalRunOptions): Promise<EvalSuiteRun>;
}

export interface CostEvent {
  runId: string;
  provider: z.infer<typeof ProviderKey>;
  costUsd: number;
  isEstimate: boolean;
}

export interface Telemetry {
  recordCost(event: CostEvent): void;
}

export * from "./exports.gen";
