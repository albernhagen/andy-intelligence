import { z } from "zod";
import { Id, RunStep, Timestamp } from "./common";
import { RunBlocker } from "./blockers";

/** Longest stored reason a failed agent task leaves on its ticket (ADR-0177). */
export const NEEDS_YOU_REASON_MAX = 300;

/** Longest evidence quote a failure cause keeps (AI-653). */
export const FAILURE_EVIDENCE_MAX = 200;

/**
 * Why an agent task failed, by fixed rules over its executor's reason, status and checks (AI-653,
 * ADR-0236). `executor_limit`: the executor refused its change (patch cap, protected path, publish
 * refused). `sandbox_blocked`: the sandbox denied a host, path or permission it needed.
 * `setup_failed`: the executor failed before the agent ran (context, credential, packages).
 * `checks_failed`: the project's checks fail on its code. `turn_limit`: it used all its turns.
 * `timeout`: it passed its deadline. `quota`: a usage, rate or budget limit stopped it.
 * `result_rejected`: the control plane rejected its result. `not_started`: its job stayed in the
 * executor host's queue twice, so the agent never ran (AI-1495). `runner_lost`: history only, a local
 * runner went away (the local runner was removed, ADR-0376; old failures still read). `unknown`:
 * no rule matched.
 */
export const FailureCause = z.enum([
  "executor_limit",
  "sandbox_blocked",
  "setup_failed",
  "checks_failed",
  "turn_limit",
  "timeout",
  "quota",
  "result_rejected",
  "not_started",
  "runner_lost",
  "unknown",
]);
export type FailureCause = z.infer<typeof FailureCause>;

/**
 * A failed task's cause and the one line that shows it (AI-653). `evidence` quotes the task's
 * or executor's own words: untrusted text, plain text only. `platform`: the platform, not the
 * ticket, is at fault, so starting the task again won't help.
 */
export const RunFailure = z.object({
  cause: FailureCause,
  evidence: z.string().max(FAILURE_EVIDENCE_MAX),
  platform: z.boolean(),
  /**
   * The blocker the task reported that decided the cause (AI-669, ADR-0241); absent when a text
   * pattern or the executor's own reason decided it, and on failures stored before it.
   */
  blocker: RunBlocker.nullish(),
});
export type RunFailure = z.infer<typeof RunFailure>;

/**
 * Why a ticket waits on Andy after an agent task failed for good (ADR-0177), stored beside
 * `needsAttention` so the ticket page, the inbox and MCP say the same thing without reading the
 * timeline. `reason` is the task's own words: untrusted text, shown as plain text only.
 */
export const RunNeedsYouReason = z.object({
  /**
   * `task_failed`: the task ran and failed (or its result was rejected). `platform_failed`: the
   * executor failed before the agent ran (sandbox check, setup, credential), so starting it again
   * won't help. `task_lost`: history only, a local task's runner went away (the local runner was
   * removed, ADR-0376; old reasons still read).
   */
  kind: z.enum(["task_failed", "platform_failed", "task_lost"]),
  step: RunStep,
  runId: Id,
  reason: z.string().max(NEEDS_YOU_REASON_MAX),
  /** The task's log at its executor, when it has one. */
  logUrl: z.url().nullable(),
  at: Timestamp,
  /** Why it failed (AI-653); absent on reasons stored before it. */
  failure: RunFailure.nullish(),
  /** A fix task's PR (AI-1390): absent for other steps and on reasons stored before it. */
  pullRequest: z.url().nullish(),
});
export type RunNeedsYouReason = z.infer<typeof RunNeedsYouReason>;

/** Longest stored note a system flag leaves on its ticket (ADR-0189). */
export const NEEDS_YOU_NOTE_MAX = 600;

/**
 * What made the system flag a ticket (ADR-0189), other than a failed agent task. Every system or
 * agent flag names one, so Andy is never flagged without a why and a next step. The words for
 * each live in `CAUSE_ADVICE` (packages/domain/src/needs-you-reason.ts).
 */
export const NeedsYouCause = z.enum([
  /** Open questions (asked, promoted or held gaps): the questions are the ask. */
  "questions",
  /** History only: ticket plans were removed (AI-769); old flags still read. */
  "plan_review",
  /** Refine ended with nothing to ask, but the Definition of Ready still misses fields. */
  "not_ready",
  /** 2 hours in Verifying. */
  "verifying_stuck",
  /** AI-879: its PR head had every preview check it may get (`PREVIEW_CHECKS_PER_HEAD`). */
  "preview_check_cap",
  /** 2 hours in Verifying after a hand move in, so no verify task watches it. */
  "verifying_moved_by_hand",
  /** An hour in Ready for review with no open PR, so no merge will move it on (AI-1012). */
  "review_no_pr",
  /** The verify task failed it, or its fix couldn't be queued. */
  "verify_failed",
  /** Verify tasks ended without a verdict too often. */
  "verify_cap",
  /** The deploy of its merge failed. */
  "deploy_failed",
  /** Refine gave up (or couldn't start, see `start_failed`). */
  "refine_cap",
  /** Build or plan tasks gave up. */
  "build_cap",
  /** A task couldn't start: `SystemNeedsYouReason.start` says what refused it (AI-868). */
  "start_failed",
  /** CI fix tasks used up on its PR. */
  "fix_cap",
  /** Sync tasks used up on its PR for the day. */
  "sync_cap",
  /** An update from main stopped on its PR: a conflict it couldn't resolve, or checks failed after the merge (AI-715). */
  "sync_stopped",
  /** Its PR was closed unmerged. */
  "pr_closed",
  /** A required check never reported on its PR's head while every other check finished (AI-994). */
  "required_check_missing",
  /** The PR is one only Andy merges (kept or protected paths). */
  "merge_hold",
  /** A merge (queue, auto-merge, epic bookkeeping) failed or was held. */
  "merge_failed",
  /** History only: ticket plans were removed (AI-769); old flags still read. */
  "plan_rejected",
  /** The epic's stage couldn't follow its tickets. */
  "epic_sync",
  /** History only: night launches were removed (AI-769); old flags still read. */
  "night_skipped",
  /** History only: night launches were removed (AI-769); old flags still read. */
  "night_report",
  /** A ticket the system made for Andy: its description holds the steps. */
  "todo",
  /** A red main's fix task couldn't start (cap, builds off) (AI-615). */
  "main_red_fix",
  /** A platform fix task couldn't start (cap, builds off) (AI-654). */
  "platform_fix",
  /** Its platform fix is Done but its build couldn't start again (AI-654). */
  "platform_restart",
  /** A failed deploy on main filed this fix and its task couldn't start (cap, builds off) (AI-726). */
  "deploy_fix",
  /** A PR no ticket owns (a bot's, the App's, a session's) has waited over a day (AI-730). */
  "pr_unowned",
  /** A bot's red PR filed this fix and its task couldn't start (cap, builds off) (AI-730). */
  "bot_pr_fix",
  /** Tickets block each other in a `blockedBy` cycle, so none of them can start (AI-848). */
  "blocker_cycle",
  /** Its PR stalled and no automatic step can move it (AI-988): an agent PR, or the caps are spent. */
  "stalled",
  /** A weekly eval run on main scored worse than the run before it (AI-1163). */
  "eval_regressed",
  /**
   * A weekly outcome number crossed its line, so the project's Tolerance was lowered one level, or
   * was already at its lowest (AI-1069).
   */
  "tolerance_lowered",
]);
export type NeedsYouCause = z.infer<typeof NeedsYouCause>;

/**
 * What refused a task's start (AI-868, ADR-0355): `routing`: no route of the project's model
 * settings is usable; `model_pin`: the ticket's model pin is one of the unusable routes; `cap`: a
 * cap on agent tasks or spend (a full slot, the spend cap, the quota reserve, the API limit);
 * `builds_off`: the project's builds are turned off; `dispatch`: the executor refused the agent
 * task, or starting it failed with an error none of the others covers.
 */
export const StartRefusal = z.enum(["routing", "model_pin", "cap", "builds_off", "dispatch"]);
export type StartRefusal = z.infer<typeof StartRefusal>;

/** A `start_failed` flag's refusal and the task it was for (AI-868). */
export const StartFailure = z.object({
  refusedBy: StartRefusal,
  step: z.enum(["refine", "build"]),
});
export type StartFailure = z.infer<typeof StartFailure>;

/**
 * Why the system flagged a ticket (ADR-0189): the cause and the note it wrote on the timeline,
 * which says what to do. System-written, but it can quote names from outside (check names, PR
 * numbers): plain text only.
 */
export const SystemNeedsYouReason = z.object({
  kind: z.literal("system"),
  cause: NeedsYouCause,
  note: z.string().min(1).max(NEEDS_YOU_NOTE_MAX),
  at: Timestamp,
  /** The agent task the flag is about, when there is one (AI-542): linked by its step, never shown as an id. */
  run: z.object({ id: Id, step: RunStep }).optional(),
  /**
   * `start_failed` only (AI-868): what refused the start, so the action and Autopilot's retry
   * match it. Absent on flags stored before it (the note decides: dispatch or routing).
   */
  start: StartFailure.optional(),
  /**
   * `start_failed` only (AI-868): set on every flag written since `start` exists. With it and no
   * `start`, the refusal was none of the five (no repo, the ticket changed): Autopilot never
   * starts it again. Without it, the flag predates the field and its note decides.
   */
  startRecorded: z.literal(true).optional(),
  /**
   * `start_failed` only (AI-660): the code of the error that refused the start (`dor_not_met`,
   * `paused`, …). It picks the action when the refusal was none of the five.
   */
  startCode: z.string().max(40).optional(),
});
export type SystemNeedsYouReason = z.infer<typeof SystemNeedsYouReason>;

/** A failed task's reason (ADR-0177) or a system flag's (ADR-0189). */
export const NeedsYouReason = z.discriminatedUnion("kind", [
  RunNeedsYouReason,
  SystemNeedsYouReason,
]);
export type NeedsYouReason = z.infer<typeof NeedsYouReason>;
