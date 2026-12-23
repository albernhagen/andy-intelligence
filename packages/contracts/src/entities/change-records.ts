import { z } from "zod";
import { Id, RunStep, Timestamp } from "./common";
import { FindingKind, TaskCause } from "./config-proposals";

/**
 * Change records (AI-941, ADR-0507): when the PR behind an improvement merges (an accepted config
 * proposal's rules PR, a platform fix ticket's PR, later an Improve PR), the platform stores the
 * signal the change targets and its numbers over the 14 days before the merge. Once the window
 * after the merge closes, the verdict pass reads the same signal again and stores whether the
 * change helped. Plain thresholds, no model call. Every field is system data: no agent text.
 */

/** Caps and the plain thresholds of the verdict rule (ADR-0028, ADR-0191). */
export const CHANGE_RECORD_LIMITS = {
  /** Days in the before window and in the after window. */
  windowDays: 14,
  /** Fewest PRs or tasks a window needs on each side before a verdict. */
  minSample: 5,
  /** A rate this much lower (as a share of the before rate) is `helped`; this much higher, `worse`. */
  relativeChange: 0.25,
  /** Records one verdict pass decides at most. */
  perPass: 5,
  /** Ended tasks one window read takes at most. */
  maxTasks: 300,
  /** Reviewed PRs, and findings, one window read takes at most. */
  maxPulls: 100,
  maxFindings: 500,
  /** Records one project list returns at most. */
  listed: 20,
  /** Accepted config changes one merged rules PR can carry (one Accept all). */
  perPullRequest: 10,
} as const;

/**
 * Caps on the PRs Autopilot opens on verdicts (AI-947, ADR-0512; ADR-0028, ADR-0191). Used by
 * @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 * @public
 */
export const CHANGE_FOLLOW_UP_LIMITS = {
  /** Revert and retire PRs per project per week (Monday to Sunday, UTC), undone ones included. */
  perWeek: 2,
  /** Second-window reads one pass makes at most, across projects. */
  secondReadsPerPass: 5,
  /** Failed tries (a PR that won't open, a read that throws) before a record gets no more. */
  triesPerRecord: 3,
  /** Hours a record waits after a failed try before the next. */
  retryAfterHours: 24,
} as const;

/** What filed the change. `improve_pr` is reserved for the Improve agent's PRs (epic AI-938). */
export const ChangeRecordSource = z.enum(["config_proposal", "platform_fix", "improve_pr"]);
export type ChangeRecordSource = z.infer<typeof ChangeRecordSource>;

/** A platform failure's signature (`platformSignature`): the cause and an 8-hex-digit hash. */
export const FailureSignature = z.string().regex(/^[a-z][a-z0-9_-]{0,39}-[0-9a-f]{8}$/);

/**
 * The signal a change targets: a review finding kind (share of reviewed PRs with findings that
 * carry it), an agent-task cause (share of the step's ended tasks with it), or a platform failure
 * signature (share of ended agent tasks that failed with it).
 */
export const ChangeSignal = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("finding_kind"), findingKind: FindingKind }),
  z.object({ kind: z.literal("task_cause"), step: RunStep, cause: TaskCause }),
  z.object({ kind: z.literal("failure_signature"), signature: FailureSignature }),
]);
export type ChangeSignal = z.infer<typeof ChangeSignal>;

const count = z.number().int().nonnegative();

/** One window's numbers: `count` of `total` PRs or tasks showed the signal. */
export const SignalWindow = z.object({
  from: Timestamp,
  to: Timestamp,
  count,
  total: count,
  /** False when the read hit its cap, so some PRs or tasks may be missing. */
  complete: z.boolean(),
});
export type SignalWindow = z.infer<typeof SignalWindow>;

/** What the after window showed against the before window. */
export const ChangeVerdict = z.enum(["helped", "no_effect", "worse", "not_enough_data"]);
export type ChangeVerdict = z.infer<typeof ChangeVerdict>;

export const ChangeRecordId = z.string().regex(/^[A-Za-z0-9-]{1,80}$/);

export const ChangeRecord = z.object({
  /**
   * `config-<changeId>`, `fix-<ticketId>` or `improve-<runId>` (AI-1120: the Improve run behind the
   * PR): one record per source, so a redelivery adds none.
   */
  id: ChangeRecordId,
  /** The project whose signal is measured. */
  projectId: Id,
  /** The project the source lives in (a platform fix ticket's is the platform project). */
  sourceProjectId: Id,
  source: ChangeRecordSource,
  configChangeId: Id.nullable(),
  ticketId: Id.nullable(),
  ticketKey: z.string().max(40).nullable(),
  pullRequest: z.object({
    repo: z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/),
    number: z.number().int().positive(),
  }),
  signal: ChangeSignal,
  mergedAt: Timestamp,
  before: SignalWindow,
  /** Null until the verdict pass reads it. */
  after: SignalWindow.nullable(),
  /** When the after window closes; null once decided, so the pass's query skips it. */
  dueAt: Timestamp.nullable(),
  /** The after window was extended once for too little data. */
  extended: z.boolean(),
  verdict: ChangeVerdict.nullable(),
  decidedAt: Timestamp.nullable(),
  /**
   * AI-947: a rule decided `no_effect` gets a second window, the 14 days after `after`, read once
   * it closes; `secondVerdict` compares it with `before` the same way. Absent until read.
   */
  second: SignalWindow.nullish(),
  secondVerdict: ChangeVerdict.nullish(),
  /**
   * AI-947 (ADR-0512): the PR Autopilot opened on the verdict, so it opens at most one per
   * record, Undo included: `revert` on `worse`, `retire` (removes the rule) on `no_effect` twice.
   * `pullRequest` is null when there was nothing to take out (the rule had already left the file).
   */
  followUp: z
    .object({
      kind: z.enum(["revert", "retire"]),
      at: Timestamp,
      pullRequest: z.object({ number: z.number().int().positive(), url: z.url() }).nullable(),
    })
    .nullish(),
  /**
   * AI-947: failed follow-up tries (the PR wouldn't open, or the second window's read threw). The
   * record waits `retryAfterHours` after each and gets no more after `triesPerRecord`.
   */
  followUpFailures: z.object({ count: z.number().int().positive(), lastAt: Timestamp }).nullish(),
});
export type ChangeRecord = z.infer<typeof ChangeRecord>;

/**
 * The record id for a source: one per accepted config change, one per platform fix ticket. Used
 * by @andy/domain, the API and the web through `exports.gen.ts`, which knip doesn't follow.
 * @public
 */
export const changeRecordId = (
  source: { configChangeId: string } | { ticketId: string } | { improveRunId: string },
) =>
  "configChangeId" in source
    ? `config-${source.configChangeId}`
    : "ticketId" in source
      ? `fix-${source.ticketId}`
      : `improve-${source.improveRunId}`;

/**
 * AI-1120: an Improve run's fields. `expectedSignal` is the signal its PR is expected to move;
 * when that PR merges, the change record measures it. Null on every other run.
 */
export const runImproveFields = {
  expectedSignal: ChangeSignal.nullable().default(null),
};
