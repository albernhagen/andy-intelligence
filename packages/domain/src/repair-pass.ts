import type { Project, WatchdogQueue, WorkTracker } from "@andy/contracts";
import type { OpenPrPass, OpenPrProjectResult } from "./open-pr-pass";
import type { RunService } from "./runs";
import type { StallCheck, StallCheckResult } from "./stall-check";

/**
 * The hourly repair pass (AI-1512): once an hour it queues one repair task per project that is
 * not paused and has builds on. Each task runs that project's open PR pass (`open-pr-pass.ts`),
 * then releases the file leases closed tickets still hold (AI-1568), then its stall check
 * (`stall-check.ts`), so what a missed GitHub event left stuck is repaired every hour however many
 * projects there are, and a slow project takes no time from another.
 * The tasks are spread over the hour (`REPAIR_SPACING_MS`), so they never burst past the watchdog
 * routes' limit of 30 calls a minute, which would drop the same last projects every hour.
 *
 * A project on hold (paused, or builds off) gets no task: the pass itself releases those leases and
 * closes its stalls, which is a few store calls and no GitHub call.
 *
 * Automatic everywhere: the control plane queues the next pass on its watchdog queue at boot and
 * before every pass, so managed projects get it with no file of their own.
 */

/**
 * Wall-clock time after which one project's repair task starts on no more stalls, under the 60 s
 * request (and queue dispatch) limit. The open PR pass before it starts no step after 40 s
 * (`OPEN_PR_PASS_BUDGET_MS`); finding and recording the stalls always runs.
 */
export const REPAIR_TASK_BUDGET_MS = 50_000;

/**
 * Time between two projects' repairs: 5 a minute, what the queue can run when each of its 5 slots
 * takes a full 60 s, and a sixth of the watchdog routes' rate limit. Past 300 projects (or in a
 * pass delivered late) the repairs share what is left of the hour instead.
 */
export const REPAIR_SPACING_MS = 12_000;

const HOUR_MS = 3_600_000;

export interface RepairPassDeps {
  tracker: Pick<WorkTracker, "listProjects" | "getProject">;
  /** Null without GitHub: the task runs the stall check alone. */
  openPrs: Pick<OpenPrPass, "hourlyPass"> | null;
  /** Null without the stall store: the task runs the open PR pass alone. */
  stalls: Pick<StallCheck, "project"> | null;
  leases: Pick<RunService, "releaseClosedLeases">;
  /** Wakes the project's build queue after a lease is released. */
  wake: (projectId: string) => Promise<void>;
  queue: Pick<WatchdogQueue, "scheduleCheck">;
  now: () => Date;
}

export interface ProjectRepairResult {
  projectId: string;
  /** Null when it couldn't run (logged) or there is no GitHub. */
  openPrs: OpenPrProjectResult | null;
  /** Null when there is no stall store. */
  stalls: StallCheckResult | null;
}

function log(severity: "INFO" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "repair-pass", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/**
 * The hour a pass delivered at `now` is for. Counted a minute ahead, so a delivery a moment early
 * is still for the hour it was queued for.
 */
export function repairHour(now: Date): Date {
  return new Date(Math.floor((now.getTime() + 60_000) / HOUR_MS) * HOUR_MS);
}

const onHold = (project: Project) => project.paused || !project.buildEnabled;

export class RepairPass {
  constructor(private readonly deps: RepairPassDeps) {}

  /**
   * Queues the next pass (idempotent per hour): at boot and before every pass, so the chain
   * restarts with the next deploy if a delivery is ever lost. Never throws.
   */
  async scheduleNext(): Promise<string | null> {
    const at = new Date(repairHour(this.deps.now()).getTime() + HOUR_MS).toISOString();
    try {
      await this.deps.queue.scheduleCheck({ kind: "repair_pass", at });
      return at;
    } catch (err) {
      log("ERROR", "next repair pass not queued", { at, error: errorText(err) });
      return null;
    }
  }

  /**
   * Queues each project's repair for this hour, spread over it (idempotent per project and hour,
   * so a pass delivered twice queues each once) and returns the projects queued. One that
   * couldn't be queued is logged and waits for the next hour. Never throws.
   */
  async pass(): Promise<string[]> {
    let projects: Project[];
    try {
      projects = await this.deps.tracker.listProjects();
    } catch (err) {
      log("ERROR", "repair pass couldn't list projects", { error: errorText(err) });
      return [];
    }
    const now = this.deps.now();
    const hour = repairHour(now).getTime();
    const start = Math.max(hour, now.getTime());
    const due = projects.filter((p) => !onHold(p));
    const spacing = Math.min(REPAIR_SPACING_MS, (hour + HOUR_MS - start) / due.length);
    const queued: string[] = [];
    for (const [i, { id: projectId }] of due.entries()) {
      const at = new Date(start + Math.floor(i * spacing)).toISOString();
      try {
        await this.deps.queue.scheduleCheck({ kind: "repair_project", projectId, at });
        queued.push(projectId);
      } catch (err) {
        log("ERROR", "project repair not queued", { projectId, at, error: errorText(err) });
      }
    }
    // Last, so a slow store never keeps a project from being queued.
    for (const project of projects.filter(onHold)) {
      await this.releaseLeases(project.id);
      await this.deps.stalls?.project(project);
    }
    return queued;
  }

  /** AI-1568: releases closed tickets' leases, so a Ready ticket they held back starts now. */
  private async releaseLeases(projectId: string): Promise<void> {
    const released = await this.deps.leases.releaseClosedLeases(projectId);
    if (released.length === 0) return;
    await this.deps.wake(projectId).catch((err: unknown) =>
      log("ERROR", "build queue not woken after a lease release", {
        projectId,
        error: errorText(err),
      }),
    );
  }

  /** One project's repair task; null when the project is gone. Never throws. */
  async project(projectId: string): Promise<ProjectRepairResult | null> {
    const startedAt = this.deps.now().getTime();
    const openPrs = (await this.deps.openPrs?.hourlyPass(projectId)) ?? null;
    // Before the stall check, so a ticket a closed ticket's lease held back isn't judged stuck.
    await this.releaseLeases(projectId);
    try {
      // Read after the pass, so a project paused meanwhile gets no stall repair.
      const project = await this.deps.tracker.getProject(projectId);
      if (!project) return null;
      const inTime = () => this.deps.now().getTime() - startedAt < REPAIR_TASK_BUDGET_MS;
      const stalls = (await this.deps.stalls?.project(project, inTime)) ?? null;
      return { projectId, openPrs, stalls };
    } catch (err) {
      log("ERROR", "project repair couldn't read the project", {
        projectId,
        error: errorText(err),
      });
      return { projectId, openPrs, stalls: null };
    }
  }
}
