import { z } from "zod";
import { ResultBlockers } from "./blockers";
import { Timestamp } from "./common";
import { stoppedChecksFields } from "./sync";

/**
 * Fix runs (AI-443, ADR-0178): when a required CI check fails on an open agent PR, one short run
 * on the PR's branch gets the failing checks' logs, fixes the cause, and the executor pushes the
 * fix once the project's checks pass in its sandbox. A fix run is a Run with step `fix`; its PR's
 * build run keeps the PR's fix state. At most `MAX_FIX_RUNS_PER_PR` per PR, one per PR head.
 * AI-1226: a session's PR linked to a ticket gets fix runs too; it has no build run, so its
 * fix state is read from its own fix runs, matched by the PR.
 */

/**
 * Fix runs per PR for failed CI checks that reached the executor, ever (ADR-0028). One more isn't
 * counted: the PR's first retry after main fixed its failing tests (ADR-0780).
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const MAX_FIX_RUNS_PER_PR = 2;
/**
 * Fix runs per PR for review findings only (AI-831, ADR-0293), counted apart from CI ones.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const MAX_REVIEW_FIX_RUNS_PER_PR = 2;

/**
 * How a fix run ended. `not_fixed` flags the ticket Needs-you; nothing was pushed. `answered`
 * (AI-831): no code change; every open review finding got a reply, posted on the PR, and the
 * failed review checks are re-run on that head once.
 */
export const FixOutcome = z.enum(["fixed", "not_fixed", "answered"]);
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
  /**
   * AI-994: a required check never reported on the head while every other check finished; a fix
   * task can't make it report, so none starts and Andy is told once per head.
   */
  "required_check_missing",
  /** AI-1391: the last fix's push hit GitHub's API limit; its retry waits for the reset. */
  "github_limit",
  /**
   * AI-1566: the default branch fails the same required checks for the same reason, so its own fix
   * comes first; once it is green it is merged into the PR, whose checks then run again.
   */
  "main_red",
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
  /** Failed review checks one run is told about (AI-831): both review roles. */
  reviews: 2,
  /** Characters of one review comment put in the prompt (AI-831). */
  reviewChars: 20_000,
  /** Replies to review findings one run returns, and each one's size. */
  replies: 10,
  replyTitle: 300,
  replyEvidence: 1500,
} as const;

/** What a fix run did about one review finding (AI-831, ADR-0293). */
export const FixReply = z.strictObject({
  /** The finding's title as the review wrote it. */
  finding: z.string().min(1).max(FIX_LIMITS.replyTitle),
  /** `fixed`: changed with a test; `not_a_problem`: answered with evidence, no change. */
  answer: z.enum(["fixed", "not_a_problem"]),
  evidence: z.string().min(1).max(FIX_LIMITS.replyEvidence),
});
export type FixReply = z.infer<typeof FixReply>;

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
  /** AI-831: one entry per review finding it fixed or answered; empty without review findings. */
  replies: z.array(FixReply).max(FIX_LIMITS.replies).default([]),
  /** AI-669 (ADR-0241): what in its environment stopped it; optional, read leniently. */
  blockers: ResultBlockers,
});
export type FixOutput = z.infer<typeof FixOutput>;

/**
 * AI-1391 (ADR-0708): why a fix run ended with no new commit on the PR's head. `no_change`: the
 * agent left no change to push (text only, its own `not_fixed`, or it stopped early).
 * `push_failed`: there was a change and the executor couldn't or wouldn't push it; `reason` is
 * the executor's.
 */
export const FixNoPush = z.object({
  cause: z.enum(["no_change", "push_failed"]),
  /** The executor's or the agent's words: untrusted text, shown as plain text only. */
  reason: z.string().max(FIX_LIMITS.reason),
  /**
   * Whether the fix dispatcher looks at the head once more before Andy is asked: one more fix run
   * starts if the PR still stands on it; a PR that moved on is left to its new head's checks.
   * AI-1449: false when the platform failed the run, then true once its platform fix closed.
   */
  retry: z.boolean(),
});
export type FixNoPush = z.infer<typeof FixNoPush>;

/** On a fix run: the PR it fixes and how it ended. */
export const FixRunRecord = z.object({
  /**
   * The build run that opened the PR; null for a session's PR linked to the ticket
   * (AI-1226), whose fix tasks are counted by `pullRequest`.
   */
  buildRunId: z.string().min(1).max(64).nullable(),
  pullRequest: z.url(),
  number: z.number().int().positive(),
  /**
   * The PR's head branch (`agent/<KEY>/<buildRunId>`, or a session's `claude/<name>` or
   * `<KEY>/<name>`): the only branch the run may push.
   */
  branch: z.string().min(1).max(200),
  /** The PR head whose checks failed. */
  headSha: Sha,
  /** The required checks that failed on that head (names only), then any failed review checks. */
  checks: z.array(CheckName).max(FIX_LIMITS.checks + FIX_LIMITS.reviews),
  outcome: FixOutcome.nullable(),
  /**
   * AI-831: whether the run may end `answered`: review findings alone, all from the adversarial
   * review, none a blocker. Set by the control plane when it starts the run, not by the agent.
   */
  answerable: z.boolean().default(false),
  /** The commit pushed (fixed only). */
  pushedSha: Sha.nullable(),
  reason: z.string().max(FIX_LIMITS.reason).nullable(),
  /**
   * AI-1365: the update-from-main task whose failing checks this fix task got (its second
   * route, before Andy is flagged); absent or null for a fix after the PR's own checks failed.
   */
  afterSync: z.string().min(1).max(64).nullable().optional(),
  /** AI-1391: why it pushed nothing; absent while it runs, once it pushed, and when it answered. */
  noPush: FixNoPush.nullable().optional(),
  /** AI-1391: the fix run on this head that pushed nothing, when this run is its one retry. */
  afterNoPush: z.string().min(1).max(64).nullable().optional(),
  ...stoppedChecksFields,
  /**
   * AI-1529 (ADR-0765): when its PR got main merged in after main changed the tests that stopped
   * this run. The next fix run is its one retry. The PR's first run with this set uses none of the
   * PR's fix runs (ADR-0780).
   */
  mainRetryAt: Timestamp.nullable().optional(),
  /** AI-1529: the head that merge made, once its checks finished; no fix there gets that retry. */
  mainRetryHeadSha: Sha.nullable().optional(),
});
export type FixRunRecord = z.infer<typeof FixRunRecord>;

/**
 * AI-982 (ADR-0481): follow-up tickets one PR head may get for review findings left after its
 * review fix tasks ran out (ADR-0191: automatic writes are capped). More findings go to Andy.
 */
export const MAX_DEFERRED_FINDINGS = 3;

/**
 * AI-982 (ADR-0481): the head whose leftover should-fix and question findings were filed as
 * follow-up tickets, and the `review-deferred` label put on the PR so its review check passes.
 * `token` is the claim of the instance that files them (a second instance backs off); `tickets`
 * are the keys filed, empty until the label is on.
 */
export const ReviewDeferral = z.object({
  headSha: Sha,
  at: Timestamp,
  token: z.string().min(1).max(64),
  tickets: z.array(z.string().min(1).max(32)).max(MAX_DEFERRED_FINDINGS),
});
export type ReviewDeferral = z.infer<typeof ReviewDeferral>;

/**
 * AI-1484 (ADR-0730): the code host refused to merge this head because of `tool`'s code scanning
 * alerts. `reading` is what the tool's check said then: while it still says the same, the head
 * counts as a failed check; once it changes (alerts dismissed, a new scan), it is judged afresh.
 */
export const ScanRefusal = z.object({
  headSha: Sha,
  tool: CheckName,
  reading: z.string().max(1000),
});
export type ScanRefusal = z.infer<typeof ScanRefusal>;

/** On a PR's build run: why a wanted fix waits, and the head the cap last flagged. */
export const PrFixState = z.object({
  /** The head whose failed checks want a fix that has not started; null when none is wanted. */
  wantedHeadSha: Sha.nullable(),
  waiting: FixWaitReason.nullable(),
  /** The head for which Andy was told the cap is used up, so he is told once per head. */
  capFlaggedHeadSha: Sha.nullable(),
  /** AI-831: the answered head whose failed review checks were re-run, so it happens once. */
  reviewRerunHeadSha: Sha.nullable().default(null),
  /** AI-994: the head for which Andy was told a required check never reported, once per head. */
  missingFlaggedHeadSha: Sha.nullable().default(null),
  /** AI-982: the head whose leftover review findings became follow-up tickets. */
  deferral: ReviewDeferral.nullable().default(null),
  /** AI-1484: the last merge the code host refused over code scanning alerts. */
  scanRefusal: ScanRefusal.nullable().default(null),
});
export type PrFixState = z.infer<typeof PrFixState>;

/** @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow. */
export const PR_FIX_EMPTY: PrFixState = {
  wantedHeadSha: null,
  waiting: null,
  capFlaggedHeadSha: null,
  reviewRerunHeadSha: null,
  missingFlaggedHeadSha: null,
  deferral: null,
  scanRefusal: null,
};

/** Spread into `Run`. Defaults keep older documents readable (no schema version bump). */
export const runFixFields = {
  /** A fix run's PR and outcome; null for other steps. */
  fixRun: FixRunRecord.nullable().default(null),
  /** A build run's PR fix state; null until a required check first fails on its PR. */
  prFix: PrFixState.nullable().default(null),
};
