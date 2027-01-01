import { z } from "zod";
import { ResultBlockers } from "./blockers";
import { Timestamp } from "./common";

/**
 * Sync runs (AI-72, ADR-0083): when the default branch moves, each open agent PR that conflicts
 * with it merges it, reruns the project's checks and pushes; a session's PR linked to a ticket
 * too (AI-715). A sync run is a Run with step `sync`; an agent PR's build run keeps the PR's sync
 * state, a session PR's state is read from its sync runs.
 */

/**
 * How a sync run ended. The last two stop syncs on the PR head: one more after 24 hours, or sooner
 * once main changes a test file its checks failed in, then none (ADR-0280, ADR-0765).
 */
export const SyncOutcome = z.enum([
  "synced",
  "already_current",
  "conflict_unresolved",
  "checks_failed",
]);
export type SyncOutcome = z.infer<typeof SyncOutcome>;

/**
 * Outcomes that flag the ticket Needs-you and stop syncs on the PR head: it gets one more sync
 * after 24 hours if it still conflicts, then none until the head changes (ADR-0280).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const SYNC_STOP_OUTCOMES: readonly SyncOutcome[] = ["conflict_unresolved", "checks_failed"];

/** Why a wanted sync run didn't start (ADR-0083). */
export const SyncWaitReason = z.enum([
  "paused",
  "global_cap",
  "quota_reserve",
  /** Quota at warn and an agent task in flight somewhere (AI-92). */
  "quota_warn",
  "daily_cap",
  /** Another run of the ticket is in flight. */
  "ticket_busy",
  /** Builds are off for the project, or no executor is connected. */
  "builds_off",
  /** More open agent PRs than one tick checks; it comes first on the next tick. */
  "pr_cap",
  /** More merges into the default branch may still come: it starts once the batch ends (AI-1578). */
  "merge_batch",
]);
export type SyncWaitReason = z.infer<typeof SyncWaitReason>;

/** Caps on agent text and lists in a sync result (ADR-0028). */
export const SYNC_LIMITS = {
  files: 50,
  path: 300,
  reason: 2000,
  summary: 4000,
  /** AI-1529: test files a stopped task's failed checks named. */
  failedFiles: 20,
} as const;
const Path = z.string().min(1).max(SYNC_LIMITS.path);
const Sha = z.string().regex(/^[0-9a-f]{40}$/);

/** One check the sync agent ran: the shape of a build's `BuildCheck` (kept here: no import cycle). */
const SyncCheck = z.strictObject({
  command: z.string().min(1).max(200),
  passed: z.boolean(),
  output: z.string().max(2000),
});

/**
 * What the sync agent returns. Untrusted agent output, every field capped (ADR-0028);
 * `platform/procedures/sync.schema.json` is the agent's copy, this is the check.
 */
export const SyncOutput = z.strictObject({
  outcome: z.enum(["synced", "conflict_unresolved", "checks_failed"]),
  summary: z.string().min(1).max(SYNC_LIMITS.summary),
  /** Files that conflicted (resolved or not). */
  conflictFiles: z.array(Path).max(SYNC_LIMITS.files),
  /** Why it stopped, for Andy; empty when synced. */
  reason: z.string().max(SYNC_LIMITS.reason),
  verification: z.array(SyncCheck).max(10),
  /** AI-669 (ADR-0241): what in its environment stopped it; optional, read leniently. */
  blockers: ResultBlockers,
});
export type SyncOutput = z.infer<typeof SyncOutput>;

/**
 * AI-853: the newest PR merged into the default branch that the synced PR lacked when its sync
 * started, read from the squash commit's title (`... (#123)`): the likely source of the conflict.
 * The title is a person's PR title: untrusted text, shown only.
 */
export const MergedPrRef = z.object({
  number: z.number().int().positive(),
  title: z.string().max(256),
});
export type MergedPrRef = z.infer<typeof MergedPrRef>;

/**
 * AI-1529 (ADR-0765): on a sync or fix run, what says whether a later merge to main may have fixed
 * the checks that stopped it.
 */
export const stoppedChecksFields = {
  /** The default branch's tip when the run started; absent or null when it wasn't read. */
  mainSha: Sha.nullable().optional(),
  /** Test files its failed checks named: untrusted text, only compared with main's paths. */
  failedFiles: z.array(Path).max(SYNC_LIMITS.failedFiles).optional(),
};

/** On a sync run: the PR it syncs and how it ended. */
export const SyncRunRecord = z.object({
  /** The build run that opened the PR; null for a session's PR, which no build run opened (AI-715). */
  buildRunId: z.string().min(1).max(64).nullable(),
  pullRequest: z.url(),
  number: z.number().int().positive(),
  /**
   * The PR's head branch (`agent/<KEY>/<buildRunId>`, or a session's `claude/<name>` or
   * `<KEY>/<name>`, AI-715): the only branch the run may push.
   */
  branch: z.string().min(1).max(200),
  /** The PR head when the run started. */
  headSha: Sha,
  outcome: SyncOutcome.nullable(),
  /** The merge commit pushed (synced only). */
  pushedSha: Sha.nullable(),
  conflictFiles: z.array(Path).max(SYNC_LIMITS.files),
  reason: z.string().max(SYNC_LIMITS.reason).nullable(),
  /** AI-853: the merged PR the conflict likely came from; absent or null when unknown. */
  mergedPr: MergedPrRef.nullable().optional(),
  ...stoppedChecksFields,
});
export type SyncRunRecord = z.infer<typeof SyncRunRecord>;

/** On a PR's build run: whether a sync is wanted, why it waits, and whether syncs are stopped. */
export const PrSyncState = z.object({
  /** Since when a sync is wanted and not started (queued); null when none is. */
  pendingSince: Timestamp.nullable(),
  /** Why the wanted sync hasn't started; null when it isn't waiting. */
  waiting: SyncWaitReason.nullable(),
  /**
   * The PR head a sync stopped on (conflict_unresolved or checks_failed): no sync starts on it,
   * except one more after 24 hours or once main fixes its checks, read from the sync runs
   * (ADR-0280, ADR-0765).
   */
  stoppedHeadSha: Sha.nullable(),
  stoppedReason: z.string().max(SYNC_LIMITS.reason).nullable(),
  /** The UTC day (YYYY-MM-DD) the daily cap last flagged the ticket, so it flags once a day. */
  capFlaggedDay: z.string().max(10).nullable(),
  /** When a tick last checked the PR on the host; orders the PRs once there are more than a tick checks. */
  checkedAt: Timestamp.nullable().default(null),
});
export type PrSyncState = z.infer<typeof PrSyncState>;

/** @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow. */
export const PR_SYNC_EMPTY: PrSyncState = {
  pendingSince: null,
  waiting: null,
  stoppedHeadSha: null,
  stoppedReason: null,
  capFlaggedDay: null,
  checkedAt: null,
};

/** Spread into `Run`. Defaults keep older documents readable (no schema version bump). */
export const runSyncFields = {
  /** A sync run's PR and outcome; null for other steps. */
  syncRun: SyncRunRecord.nullable().default(null),
  /** A build run's PR sync state; null until main first moves under its PR. */
  prSync: PrSyncState.nullable().default(null),
  /**
   * AI-1578: since when a build's PR that waited for Andy's merge is being updated from the default
   * branch: set when it starts to conflict, null again once the gate finds it ready for his merge.
   */
  updatingSince: Timestamp.nullable().optional(),
  /**
   * AI-1578: the PR head an update tick found conflicting when it set `updatingSince`. Only on
   * that head may a tick clear it; a newer head is the merge check's to judge.
   */
  updatingHeadSha: Sha.nullable().optional(),
  /**
   * AI-852: how many times the merge queue asked for its PR to be updated from the default
   * branch (the queue entry's `syncs`); 0 until the first one.
   */
  queueUpdates: z.number().int().nonnegative().max(1000).default(0),
};
