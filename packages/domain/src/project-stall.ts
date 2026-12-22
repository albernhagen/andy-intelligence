import type { Project, ProjectIdle, ProjectIdleReason } from "@andy/contracts";

/**
 * Project stall (AI-1064): whether a project that should be building has stopped, and why it
 * starts nothing. Pure; `DashboardReader` gathers the inputs. The repair ladder and the inbox row
 * reuse it later.
 */

/** How long a project with Ready tickets may go without a task start or a merge (AI-1064). */
export const STALL_AFTER_MS = 24 * 3_600_000;

/** Reasons that mean the project is held on purpose, so it is never stalled. */
const PAUSES: ReadonlySet<ProjectIdleReason> = new Set([
  "paused",
  "auto_build_off",
  "quota_reserve",
]);

export interface ProjectStallInput {
  project: Pick<Project, "paused" | "autoBuild" | "lastDispatch">;
  /** Ready tickets that aren't epics. */
  readyTickets: number;
  /** The newest agent task start found, or null. */
  lastTaskStartAt: string | null;
  lastMergeAt: string | null;
  now: Date;
}

/** Why the project starts nothing now: a pause, no Ready tickets, or the dispatcher's last wait. */
export function idleReason(
  input: Pick<ProjectStallInput, "project" | "readyTickets">,
): ProjectIdle["reason"] {
  const { project, readyTickets } = input;
  if (project.paused) return "paused";
  if (!project.autoBuild) return "auto_build_off";
  const decision = project.lastDispatch?.decision ?? null;
  if (decision === "quota_reserve") return "quota_reserve";
  if (readyTickets === 0) return "nothing_ready";
  // A start, or a stored "nothing ready" that the Ready tickets now contradict, holds nothing.
  if (decision === null || decision === "started" || decision === "nothing_ready") return null;
  return decision;
}

/** The idle reason, and stalled: Ready tickets, no pause, no task start or merge for 24 hours. */
export function projectStall(input: ProjectStallInput): Pick<ProjectIdle, "reason" | "stalled"> {
  const reason = idleReason(input);
  const since = input.now.getTime() - STALL_AFTER_MS;
  const recent = (iso: string | null) => iso !== null && Date.parse(iso) >= since;
  const stalled =
    input.readyTickets > 0 &&
    !(reason !== null && PAUSES.has(reason)) &&
    !recent(input.lastTaskStartAt) &&
    !recent(input.lastMergeAt);
  return { reason, stalled };
}
