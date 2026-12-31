import type { BoardTicket, Project, Stage } from "@andy/contracts";
import { isPastDeadline } from "./dispatch-caps";

/**
 * The inbox's Now strip (AI-545): what the system is doing right now, beside what waits on Andy.
 * Three lists from the boards the work list already reads (no extra reads):
 * - running: tickets with an agent task queued or running (step, since when);
 * - stuck: tickets whose agent task ran past its deadline (AI-1246), and agent tickets in progress
 *   (or in review with no open PR) with no task, no flag and no open question, quiet for
 *   `STUCK_AFTER_MINUTES`: nothing runs and nothing tells Andy; each with its reason;
 * - shipped: tickets that reached Verifying (merged) or Done since `since`.
 * Pure, so the web strip and MCP `now` give the same lists.
 */

/** A ticket quiet this long with nothing running and nothing flagged counts as stuck. */
export const STUCK_AFTER_MINUTES = 30;
/** Entries per list (ADR-0028); `counts` keeps the full numbers. */
export const MAX_NOW_ENTRIES = 20;
/** The oldest `since` a read accepts: a week. */
export const MAX_NOW_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

export interface NowTicketRef {
  projectId: string;
  projectKey: string;
  ticketKey: string;
  title: string;
}

export interface NowRunning extends NowTicketRef {
  runId: string;
  step: NonNullable<BoardTicket["summary"]["run"]>["step"];
  status: NonNullable<BoardTicket["summary"]["run"]>["status"];
  /** When the task started, or was queued when it hasn't started. */
  since: string;
  /** AI-1495: since when it waits for a GitHub runner; null: it doesn't. */
  runnerWaitSince: string | null;
}

/**
 * Why it is stuck (AI-1246), each with its own action on the web: `task_overdue`: its agent task
 * ran past its time cap and never reported (Restart); `no_task`: in progress with no task (open
 * it); `no_open_pr`: in review with no open PR (Move to Done).
 */
export const NOW_STUCK_REASONS = ["task_overdue", "no_task", "no_open_pr"] as const;
export type NowStuckReason = (typeof NOW_STUCK_REASONS)[number];

export interface NowStuck extends NowTicketRef {
  reason: NowStuckReason;
  stage: Stage;
  /** The ticket's last change; for `task_overdue`, when its task started. */
  quietSince: string;
  /** `task_overdue` only: the task past its time cap. */
  runId?: string;
  step?: NowRunning["step"];
}

export interface NowShipped extends NowTicketRef {
  stage: Extract<Stage, "verifying" | "done">;
  at: string;
}

export interface NowStrip {
  since: string;
  counts: { running: number; stuck: number; shipped: number };
  running: NowRunning[];
  stuck: NowStuck[];
  shipped: NowShipped[];
}

export interface NowBoard {
  project: Pick<Project, "id" | "key">;
  tickets: readonly BoardTicket[];
}

const ref = (project: NowBoard["project"], t: BoardTicket): NowTicketRef => ({
  projectId: project.id,
  projectKey: project.key,
  ticketKey: t.key,
  title: t.title,
});

/** In progress with no task, or in review with no open PR: nothing moves it on. */
function quietStuck(t: BoardTicket): NowStuckReason | null {
  if (t.stage === "in_progress") return "no_task";
  if (t.stage === "ready_for_review" && t.summary.pullRequest?.state !== "open")
    return "no_open_pr";
  return null;
}

export function nowStrip(boards: readonly NowBoard[], now: Date, since: Date): NowStrip {
  const running: NowRunning[] = [];
  const stuck: NowStuck[] = [];
  const shipped: NowShipped[] = [];
  const quietBefore = now.getTime() - STUCK_AFTER_MINUTES * 60_000;
  for (const { project, tickets } of boards) {
    for (const t of tickets) {
      if (t.archived || t.type === "epic") continue;
      const run = t.summary.run;
      if (run) {
        const since = run.startedAt ?? run.createdAt ?? t.updatedAt;
        // AI-1246: past its time cap the task is stuck, not running.
        if (isPastDeadline(run, now)) {
          stuck.push({
            ...ref(project, t),
            reason: "task_overdue",
            stage: t.stage,
            runId: run.id,
            step: run.step,
            quietSince: since,
          });
        } else {
          running.push({
            ...ref(project, t),
            runId: run.id,
            step: run.step,
            status: run.status,
            since,
            runnerWaitSince: run.runnerWaitSince ?? null,
          });
        }
        continue;
      }
      const reason = quietStuck(t);
      if (
        reason &&
        t.summary.worker === "agent" &&
        !t.needsAttention &&
        t.summary.openQuestions === 0 &&
        Date.parse(t.updatedAt) < quietBefore
      ) {
        stuck.push({ ...ref(project, t), reason, stage: t.stage, quietSince: t.updatedAt });
      } else if (
        (t.stage === "verifying" || t.stage === "done") &&
        Date.parse(t.updatedAt) >= since.getTime()
      ) {
        shipped.push({ ...ref(project, t), stage: t.stage, at: t.updatedAt });
      }
    }
  }
  // Longest running and longest stuck first; newest shipped first.
  running.sort((a, b) => a.since.localeCompare(b.since));
  stuck.sort((a, b) => a.quietSince.localeCompare(b.quietSince));
  shipped.sort((a, b) => b.at.localeCompare(a.at));
  return {
    since: since.toISOString(),
    counts: { running: running.length, stuck: stuck.length, shipped: shipped.length },
    running: running.slice(0, MAX_NOW_ENTRIES),
    stuck: stuck.slice(0, MAX_NOW_ENTRIES),
    shipped: shipped.slice(0, MAX_NOW_ENTRIES),
  };
}

/**
 * The `since` a read uses: the caller's (the web sends the start of Andy's local day), else 24
 * hours ago; never older than a week or later than now.
 */
export function nowSince(requested: string | undefined, now: Date): Date {
  const t = requested ? Date.parse(requested) : Number.NaN;
  const fallback = now.getTime() - 24 * 60 * 60_000;
  if (Number.isNaN(t)) return new Date(fallback);
  return new Date(Math.min(now.getTime(), Math.max(t, now.getTime() - MAX_NOW_LOOKBACK_MS)));
}
