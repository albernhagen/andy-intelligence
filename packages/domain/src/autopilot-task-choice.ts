import type { AutopilotAskReason, Run, RunNeedsYouReason, Ticket } from "@andy/contracts";
import { AUTOPILOT_LIMITS, type AutopilotContext } from "./autopilot";
import { isHaltingTicket } from "./critical-blockers";
import { WORKFLOWS_NOT_ACCEPTED } from "./failure-cause";
import { MAX_RUN_ATTEMPTS } from "./watchdog";
import { NO_PULL_REQUEST_ERROR } from "./runs";

/**
 * The act-or-ask rules for failed agent tasks (AI-718, ADR-0258; AI-869, ADR-0326): pure, so the
 * pass (`AutopilotTasks`) and "Why you" read the same rules.
 */

/** What changed after a task failed. A merged platform fix lands on main and deploys. */
export type AutopilotChange = "deploy" | "main_commit";

export const AUTOPILOT_CHANGE_TEXT: Record<AutopilotChange, string> = {
  deploy: "the platform was deployed",
  main_commit: "a commit landed on the project's main branch",
};

/** What Autopilot does with a failed task's ticket. */
export type TaskChoice =
  | {
      act: true;
      kind: "restart_task" | "end_no_change" | "send_back_no_change" | "send_back_timeout";
      reason: string;
    }
  | { act: false; why: AutopilotAskReason };

export interface TaskContext extends AutopilotContext {
  /** Tickets Autopilot restarted a task on in the last 24 hours. */
  restartedToday: ReadonlySet<string>;
  /** Tickets Autopilot ever sent back to refine for a build with nothing to change. */
  sentBack: ReadonlySet<string>;
  /** What changed, and when; null on a pass after a task ended (no-change builds only). */
  change: { kind: AutopilotChange; at: Date } | null;
  /** Whether refine picks the ticket up on its own (the project's auto-refine). */
  autoRefine: boolean;
  /** Tickets Autopilot ever sent back to refine for a build that timed out twice (AI-869). */
  timeoutSentBack?: ReadonlySet<string>;
  /**
   * AI-1181: tickets Autopilot ever started an eval score drop's fix build on. A task of theirs
   * that failed stays Andy's: Autopilot starts no second fix.
   */
  evalFixed?: ReadonlySet<string>;
  /** Whether the quota reading shows the usage limit reset since `failedAt` (AI-869). */
  quotaReset?: (failedAt: Date) => boolean;
}

/**
 * What the ticket's failed task was, beyond its flag (AI-869): a build that found nothing to
 * change (`noChange`), or one that timed out on its last attempt (`timedOutTwice`).
 */
export interface FailedRun {
  noChange: NoChange | null;
  timedOutTwice: boolean;
}

/** A build that found nothing to change, and whether its manual update is done (null: not one). */
export interface NoChange {
  catchUpDone: boolean | null;
  /**
   * AI-1056: a manual update's build said the change is already present: its reason (agent text,
   * one line, capped). Null or absent: it didn't say so, or the ticket isn't a manual update.
   */
  alreadyPresent?: string | null;
}

/**
 * The ticket's failed task, when restarting it is Autopilot's to do: flagged as a failed task
 * (not lost, not the platform's fault), of a step Andy's box restarts. Null otherwise.
 */
export function failedTask(ticket: Ticket): RunNeedsYouReason | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  // AI-901: a failed fix for a red default branch or a failed deploy stays Andy's.
  if (isHaltingTicket(ticket)) return null;
  if (ticket.stage === "done" || ticket.stage === "cancelled") return null;
  const r = ticket.needsYouReason;
  if (r?.kind !== "task_failed" || r.failure?.platform) return null;
  if (r.step !== "refine" && r.step !== "build") return null;
  // AI-1496: refused until Andy accepts the App's workflows permission.
  if (WORKFLOWS_NOT_ACCEPTED.test(r.failure?.evidence ?? "")) return null;
  return r;
}

/** Whether the failed build found nothing to change: a valid result, no PR and no branch. */
export function isNoChangeBuild(run: Pick<Run, "step" | "error" | "branch">): boolean {
  return run.step === "build" && run.error === NO_PULL_REQUEST_ERROR && !run.branch;
}

/** Whether a failed run is a build that timed out on its last attempt (AI-869). */
export function isTimedOutTwice(
  run: Pick<Run, "step" | "attempt"> & { failure?: Run["failure"] },
): boolean {
  return (
    run.step === "build" && run.failure?.cause === "timeout" && run.attempt >= MAX_RUN_ATTEMPTS
  );
}

/** Refine's `sentBackReason` for a build that timed out on both attempts (≤ 300 characters). */
export const TIMEOUT_SENT_BACK =
  "Its build timed out on both attempts: the ticket is likely too big. Narrow it or split it into smaller tickets before the next build.";

/**
 * The act-or-ask rule for a failed task (null: not Autopilot's item, or nothing changed since it
 * failed). Ask when Autopilot is off, Andy undid an earlier action on the ticket, it already
 * restarted it today, a build was already sent back for the same reason, or the daily cap is used.
 * AI-869: a usage-limit failure waits for the quota reset instead of a change; a build that timed
 * out twice is sent back to refine at once, never restarted.
 */
export function failedTaskChoice(
  ticket: Ticket,
  failed: FailedRun | NoChange | null,
  ctx: TaskContext,
): TaskChoice | null {
  const r = failedTask(ticket);
  if (!r) return null;
  // AI-1181: a usage-limit stop is not the fix failing; it restarts once after the reset.
  if (ctx.evalFixed?.has(ticket.id) && r.failure?.cause !== "quota") {
    return { act: false, why: ctx.enabled ? "eval_fix_once" : "off" };
  }
  const run: FailedRun =
    failed && "timedOutTwice" in failed ? failed : { noChange: failed, timedOutTwice: false };
  if (run.timedOutTwice) return timeoutChoice(ticket, ctx);
  if (run.noChange) return noChangeChoice(ticket, run.noChange, ctx);
  return restartChoice(ticket, r, ctx);
}

/** Why Autopilot leaves it to Andy whatever the rule: off, undone, done once, or its daily cap. */
function ask(
  ticket: Ticket,
  ctx: TaskContext,
  once: boolean,
  why: "restarted_once" | "sent_back_once",
): TaskChoice | null {
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  if (once) return { act: false, why };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  return null;
}

/** A restart: after a change since it failed, or (`quota`) once the quota reading shows the reset. */
function restartChoice(ticket: Ticket, r: RunNeedsYouReason, ctx: TaskContext): TaskChoice | null {
  const quota = r.failure?.cause === "quota";
  const change = ctx.change;
  if (
    quota ? !ctx.quotaReset?.(new Date(r.at)) : !change || Date.parse(r.at) >= change.at.getTime()
  ) {
    return null;
  }
  const asked = ask(ticket, ctx, ctx.restartedToday.has(ticket.id), "restarted_once");
  if (asked) return asked;
  const why = quota
    ? "it stopped at the usage limit, and the quota reading shows the limit reset."
    : `${AUTOPILOT_CHANGE_TEXT[change?.kind ?? "main_commit"]} after it failed.`;
  return { act: true, kind: "restart_task", reason: `Started the ${r.step} task again: ${why}` };
}

/**
 * A build that found nothing to change: a manual update ends when its done check passes or its
 * build said the change is already present (AI-1056); any other goes back once.
 */
function noChangeChoice(ticket: Ticket, noChange: NoChange, ctx: TaskContext): TaskChoice | null {
  const present = noChange.alreadyPresent ?? null;
  const done = noChange.catchUpDone === true || present !== null;
  if (!done && !ctx.autoRefine) return null;
  const once = !done && (ctx.sentBack.has(ticket.id) || Boolean(ticket.sentBackReason));
  const asked = ask(ticket, ctx, once, "sent_back_once");
  if (asked) return asked;
  return done
    ? {
        act: true,
        kind: "end_no_change",
        reason:
          noChange.catchUpDone === true
            ? "Its build found nothing to change, and the repo already passes the manual update's done check."
            : `Its build found nothing to change: the manual update is already present. The build said: ${present}`,
      }
    : {
        act: true,
        kind: "send_back_no_change",
        reason:
          "Its build found nothing to change, so refine re-reads it: narrow it, correct it, or say it is already done.",
      };
}

/** A build that timed out twice: back to refine once, where refine picks it up on its own. */
function timeoutChoice(ticket: Ticket, ctx: TaskContext): TaskChoice | null {
  if (!ctx.autoRefine) return null;
  const asked = ask(ticket, ctx, ctx.timeoutSentBack?.has(ticket.id) ?? false, "sent_back_once");
  if (asked) return asked;
  return {
    act: true,
    kind: "send_back_timeout",
    reason:
      "Its build timed out on both attempts, so refine re-reads it to narrow it or split it into smaller tickets.",
  };
}

/** Refine's `sentBackReason` for a build with nothing to change (≤ 300 characters). */
export const NO_CHANGE_SENT_BACK =
  "Its build found nothing to change: say what should change, narrow or correct the criteria, or say it is already done.";
