import { z } from "zod";
import { Timestamp } from "../entities";

// ── WatchdogQueue ───────────────────────────────────────────────────────────
// Delayed checks of runs at their deadline (ARCHITECTURE §7.1 run watchdog). One check per run:
// the queue delivers it to the control plane at `at`, which looks at the run once. Nothing is
// queued when no run is in flight, so nothing runs (no polling).

export const WatchdogCheck = z.object({
  runId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  /** When to deliver the check: the run's deadline. */
  at: Timestamp,
});
export type WatchdogCheck = z.infer<typeof WatchdogCheck>;

/**
 * Other delayed checks on the same queue. AI-181: whether a ticket is still in Verifying 2 hours after it entered (ADR-0114). AI-199: how a promote or rollback's workflow run
 * ended (ADR-0160). AI-588: the weekly system reviews' pass (ADR-0221), which queues the next one.
 * AI-720: whether Autopilot approves an epic breakdown once its grace period ends. AI-758: the
 * same for a milestone interview's draft (removed, ADR-0338). AI-894: an approved epic breakdown's
 * tickets, created in the background after Andy's approval returned (ADR-0300). AI-896: the same
 * for an approved plan change's milestones, epics and first tickets. AI-897: an accepted config
 * change's PR, opened after Andy's accept returned. AI-1088: a new project's baseline PRs, a held
 * accept's repair refine and a closed ticket's follow-ups, each after the user's action answered.
 */
const CheckSubject = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);
/**
 * AI-966: the most tries a settings apply gets after GitHub's API limit, the first included;
 * AI-1285: the same after a timeout.
 */
export const SETTINGS_RETRY_ATTEMPTS_MAX = 5;
export const QueuedCheck = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("verifying"),
    projectId: CheckSubject,
    ticketId: CheckSubject,
    at: Timestamp,
  }),
  z.object({
    kind: z.literal("release"),
    projectId: CheckSubject,
    requestId: CheckSubject,
    at: Timestamp,
  }),
  z.object({ kind: z.literal("weekly_reviews"), at: Timestamp }),
  z.object({
    kind: z.literal("autopilot_draft"),
    projectId: CheckSubject,
    epicId: CheckSubject,
    at: Timestamp,
  }),
  // AI-917: every project dispatched again just after GitHub's API limit for the App resets.
  z.object({ kind: z.literal("github_limit"), at: Timestamp }),
  // AI-924: an Autopilot pass after an agent task couldn't be dispatched, once its limit resets.
  z.object({ kind: z.literal("autopilot_retry"), projectId: CheckSubject, at: Timestamp }),
  // AI-1082: a project's build-queue tick, run after the user's change answered. One per project
  // and second of `at`, so a burst of moves queues one tick.
  z.object({ kind: z.literal("dispatch"), projectId: CheckSubject, at: Timestamp }),
  // AI-1083: a project's Autopilot pass, run after a user's settings save answered. One per
  // project and second of `at`, like `dispatch`.
  z.object({ kind: z.literal("autopilot_pass"), projectId: CheckSubject, at: Timestamp }),
  // AI-1088: a new project's baseline PRs, opened after the create answered. One per project and
  // second of `at`.
  z.object({ kind: z.literal("baseline"), projectId: CheckSubject, at: Timestamp }),
  // AI-1088: the repair refine after a held question's accept answered, started as the accepting
  // actor's own Do all. No actor here: the step reads it from the accept's stored event. One per
  // ticket and second of `at`.
  z.object({
    kind: z.literal("held_accept"),
    projectId: CheckSubject,
    ticketId: CheckSubject,
    at: Timestamp,
  }),
  // AI-1088: what follows a ticket reaching Done or Cancelled (a platform fix's waiters, other
  // projects' Ready tickets it blocked), after the move answered. `wakeOwn` is false when the
  // move already woke the ticket's own project. One per ticket and second of `at`.
  z.object({
    kind: z.literal("ticket_closed"),
    projectId: CheckSubject,
    ticketId: CheckSubject,
    wakeOwn: z.boolean(),
    at: Timestamp,
  }),
  // AI-1512: the hourly repair pass, which queues the next one and one repair per project.
  z.object({ kind: z.literal("repair_pass"), at: Timestamp }),
  // AI-1512: one project's hourly repair: its open PR pass (AI-981), then its stall check
  // (AI-987). One per project and hour of `at`: the pass spreads the times over the hour, and a
  // pass delivered twice still queues one.
  z.object({ kind: z.literal("repair_project"), projectId: CheckSubject, at: Timestamp }),
  // AI-995: the open PR pass alone for one project, queued after its repo's settings were applied (its
  // required checks may have changed). One per project and minute of `at`.
  z.object({ kind: z.literal("open_pr_project"), projectId: CheckSubject, at: Timestamp }),
  // AI-1578 (ADR-0795): a project's updates from main, once a batch of merges into main ended. One
  // per project and second of `at`; each merge queues its own, and one delivered too early does nothing.
  z.object({ kind: z.literal("merge_batch"), projectId: CheckSubject, at: Timestamp }),
  // AI-894 (ADR-0300): an approved epic breakdown's tickets, created after Andy's approval returned.
  z.object({
    kind: z.literal("breakdown_approve"),
    projectId: CheckSubject,
    epicId: CheckSubject,
    at: Timestamp,
  }),
  // AI-896 (ADR-0300): an approved plan change's milestones, epics and first tickets, created
  // after Andy's approval returned.
  z.object({ kind: z.literal("plan_approve"), projectId: CheckSubject, at: Timestamp }),
  // AI-897 (ADR-0300): an accepted config change's PR, opened after Andy's accept returned.
  z.object({
    kind: z.literal("config_accept"),
    projectId: CheckSubject,
    changeId: CheckSubject,
    at: Timestamp,
  }),
  // AI-966: a project's platform GitHub settings applied again after GitHub's API limit resets;
  // `attempt` is the try this delivery makes (the first apply is 1), so the wait can grow.
  // AI-1285: a managed repo's merged update PR queues try 1, so the apply gets the queue's time.
  z.object({
    kind: z.literal("settings_retry"),
    projectId: CheckSubject,
    attempt: z.number().int().min(1).max(SETTINGS_RETRY_ATTEMPTS_MAX),
    at: Timestamp,
  }),
  // AI-1059: a project's automatic platform files update tried once more after it failed for a
  // cause that clears on its own (GitHub's API limit, a red default branch). One per project and
  // minute of `at`; the retry itself queues none.
  z.object({ kind: z.literal("update_retry"), projectId: CheckSubject, at: Timestamp }),
  // AI-1495: whether a dispatched run's agent job left its host's queue, each minute until it did.
  // One per run and minute of `at`, so a repeated or backup check starts no second series.
  z.object({ kind: z.literal("runner"), runId: CheckSubject, at: Timestamp }),
  // AI-1495: the deadline check of a run dispatched again: `schedule` holds one per run, taken by
  // its first dispatch.
  z.object({ kind: z.literal("run_deadline"), runId: CheckSubject, at: Timestamp }),
  // AI-1141: the source repo's ruleset check after a merge (does the PR change the ruleset?),
  // run on the queue so it retries until it has read the PR's changed files. One per PR.
  z.object({
    kind: z.literal("source_ruleset"),
    number: z.number().int().positive(),
    mergeSha: z.string().regex(/^[0-9a-f]{40}$/),
    at: Timestamp,
  }),
]);
export type QueuedCheck = z.infer<typeof QueuedCheck>;

export interface WatchdogQueue {
  /**
   * Queues the run's check for delivery at `at`. Idempotent by run ID: a second call for the
   * same run queues nothing and returns "duplicate", so a run has at most one check.
   */
  schedule(check: WatchdogCheck): Promise<"scheduled" | "duplicate">;
  /**
   * Queues one of the other checks for delivery at `at`. Idempotent per subject and time, as
   * `queuedCheckKey` names it: e.g. a Verifying check per ticket and second of `at`.
   */
  scheduleCheck(check: QueuedCheck): Promise<"scheduled" | "duplicate">;
}

/** Builds one kind's key from the check, its `at` second (rounded up) and its `at` minute. */
type CheckKeys = {
  [K in QueuedCheck["kind"]]: (
    check: Extract<QueuedCheck, { kind: K }>,
    second: number,
    minute: number,
  ) => string;
};

// A table, not a switch, so a new kind keeps one line here (AI-1083: the switch hit the
// complexity cap).
const CHECK_KEYS: CheckKeys = {
  verifying: (c, second) => `verifying-${c.ticketId}-${second}`,
  release: (c, second) => `release-${c.requestId}-${second}`,
  weekly_reviews: (_c, second) => `weekly-reviews-${second}`,
  autopilot_draft: (c, second) => `autopilot-draft-${c.epicId}-${second}`,
  // One per project and minute: a burst of failed dispatches queues one pass.
  autopilot_retry: (c, _second, minute) => `autopilot-retry-${c.projectId}-${minute}`,
  dispatch: (c, second) => `dispatch-${c.projectId}-${second}`,
  autopilot_pass: (c, second) => `autopilot-pass-${c.projectId}-${second}`,
  baseline: (c, second) => `baseline-${c.projectId}-${second}`,
  held_accept: (c, second) => `held-accept-${c.ticketId}-${second}`,
  ticket_closed: (c, second) => `ticket-closed-${c.ticketId}-${second}`,
  github_limit: (_c, _second, minute) => `github-limit-${minute}`,
  repair_pass: (_c, second) => `repair-pass-${second}`,
  // Named by the start of its hour, whatever its time in it.
  repair_project: (c, _second, minute) =>
    `repair-project-${c.projectId}-${Math.floor(minute / 60) * 3600}`,
  open_pr_project: (c, _second, minute) => `open-pr-project-${c.projectId}-${minute}`,
  merge_batch: (c, second) => `merge-batch-${c.projectId}-${second}`,
  breakdown_approve: (c, second) => `breakdown-approve-${c.epicId}-${second}`,
  plan_approve: (c, second) => `plan-approve-${c.projectId}-${second}`,
  config_accept: (c, second) => `config-accept-${c.changeId}-${second}`,
  // One per project, try and minute: repos limited in one apply queue one retry.
  settings_retry: (c, _second, minute) => `settings-retry-${c.projectId}-${c.attempt}-${minute}`,
  update_retry: (c, _second, minute) => `update-retry-${c.projectId}-${minute}`,
  runner: (c, _second, minute) => `runner-${c.runId}-${minute}`,
  run_deadline: (c, second) => `run-deadline-${c.runId}-${second}`,
  // One per PR, whatever the time: a webhook redelivery queues no second check.
  source_ruleset: (c) => `source-ruleset-${c.number}`,
};

/** The idempotency key of a queued check (also its task name on the queue). */
export function queuedCheckKey(check: QueuedCheck): string {
  const ms = Date.parse(check.at);
  const key = CHECK_KEYS[check.kind] as (c: QueuedCheck, second: number, minute: number) => string;
  return key(check, Math.ceil(ms / 1000), Math.floor(ms / 60_000));
}
