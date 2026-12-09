import { z } from "zod";
import { ResultBlockers } from "./blockers";

/**
 * Fix runs (AI-443, ADR-0178): when a required CI check fails on an open agent PR, one short run
 * on the PR's branch gets the failing checks' logs, fixes the cause, and the executor pushes the
 * fix once the project's checks pass in its sandbox. A fix run is a Run with step `fix`; its PR's
 * build run keeps the PR's fix state. At most `MAX_FIX_RUNS_PER_PR` per PR, one per PR head.
 */

/** Fix runs per PR that reached the executor, ever (ADR-0028). */
export const MAX_FIX_RUNS_PER_PR = 2;

/** How a fix run ended. `not_fixed` flags the ticket Needs-you; nothing was pushed. */
export const FixOutcome = z.enum(["fixed", "not_fixed"]);
export type FixOutcome = z.infer<typeof FixOutcome>;

/** Why a wanted fix run didn't start. */
export const FixWaitReason = z.enum([
  "paused",
  "global_cap",
  "quota_reserve",
  /** Quota at warn and an agent task in flight somewhere (AI-92). */
  "quota_warn",
  /** Another run of the ticket is in flight. */
  "ticket_busy",
  /** Builds are off for the project, or no executor is connected. */
  "builds_off",
]);
export type FixWaitReason = z.infer<typeof FixWaitReason>;

/** Caps on what a fix run reads and returns (ADR-0028). */
export const FIX_LIMITS = {
  /** Failing checks one run is told about. */
  checks: 3,
  /** Characters of one check's log put in the prompt: the end of the log. */
  logChars: 20_000,
  reason: 2000,
  summary: 4000,
} as const;

const Sha = z.string().regex(/^[0-9a-f]{40}$/);
const CheckName = z.string().min(1).max(256);

/** One check the fix agent ran: the shape of a build's `BuildCheck` (kept here: no import cycle). */
const FixCheck = z.strictObject({
  command: z.string().min(1).max(200),
  passed: z.boolean(),
  output: z.string().max(2000),
});

/**
 * What the fix agent returns. Untrusted agent output, every field capped (ADR-0028);
 * `platform/procedures/fix.schema.json` is the agent's copy, this is the check.
 */
export const FixOutput = z.strictObject({
  outcome: FixOutcome,
  summary: z.string().min(1).max(FIX_LIMITS.summary),
  /** Why it could not fix the checks, for Andy; empty when fixed. */
  reason: z.string().max(FIX_LIMITS.reason),
  verification: z.array(FixCheck).max(10),
  /** AI-669 (ADR-0241): what in its environment stopped it; optional, read leniently. */
  blockers: ResultBlockers,
});
export type FixOutput = z.infer<typeof FixOutput>;

/** On a fix run: the PR it fixes and how it ended. */
export const FixRunRecord = z.object({
  /** The build run that opened the PR. */
  buildRunId: z.string().min(1).max(64),
  pullRequest: z.url(),
  number: z.number().int().positive(),
  /** The PR's head branch (`agent/<KEY>/<buildRunId>`): the only branch the run may push. */
  branch: z.string().min(1).max(200),
  /** The PR head whose checks failed. */
  headSha: Sha,
  /** The required checks that failed on that head (names only). */
  checks: z.array(CheckName).max(FIX_LIMITS.checks),
  outcome: FixOutcome.nullable(),
  /** The commit pushed (fixed only). */
  pushedSha: Sha.nullable(),
  reason: z.string().max(FIX_LIMITS.reason).nullable(),
});
export type FixRunRecord = z.infer<typeof FixRunRecord>;

/** On a PR's build run: why a wanted fix waits, and the head the cap last flagged. */
export const PrFixState = z.object({
  /** The head whose failed checks want a fix that has not started; null when none is wanted. */
  wantedHeadSha: Sha.nullable(),
  waiting: FixWaitReason.nullable(),
  /** The head for which Andy was told the cap is used up, so he is told once per head. */
  capFlaggedHeadSha: Sha.nullable(),
});
export type PrFixState = z.infer<typeof PrFixState>;

export const PR_FIX_EMPTY: PrFixState = {
  wantedHeadSha: null,
  waiting: null,
  capFlaggedHeadSha: null,
};

/** Spread into `Run`. Defaults keep older documents readable (no schema version bump). */
export const runFixFields = {
  /** A fix run's PR and outcome; null for other steps. */
  fixRun: FixRunRecord.nullable().default(null),
  /** A build run's PR fix state; null until a required check first fails on its PR. */
  prFix: PrFixState.nullable().default(null),
};
