import type { Run, RunStore } from "@andy/contracts";

/**
 * Up next tickets' refine tasks, kept per instance between dispatch events (AI-1040). Every
 * ticket change dispatches, and the refine dispatcher read each Up next ticket's refine tasks
 * one ticket at a time (about 167 documents for AI, of some 470 per dispatch).
 *
 * A ticket's refine tasks change only when one is created or changes status. The dispatcher
 * refreshes before it reads: a ticket with a task in flight (from `listActive`, which it reads
 * anyway) or one ended since the last refresh (one bounded read of tasks ended since, which
 * covers a task created and ended in between) is read again; the rest come from here.
 */

/** Ended tasks read per refresh; past it the project's entries are dropped (ADR-0028). */
export const REFINE_RUNS_ENDED_LIMIT = 100;
/** The ended-since read starts this far back: another instance's clock may run behind. */
export const REFINE_RUNS_OVERLAP_MS = 60_000;
/** Entries this old are read again, bounding any drift (as ticket snapshots do, ADR-0028). */
export const REFINE_RUNS_MAX_AGE_MS = 6 * 60 * 60_000;
/** Projects kept per instance; the least recently refreshed goes first past it. */
export const REFINE_RUNS_MAX_PROJECTS = 200;

interface Seen {
  byTicket: Map<string, readonly Run[]>;
  /** When the entries were last brought up to date (ms). */
  checkedAt: number;
  /** When the entries were first read (ms): past the max age they are dropped. */
  startedAt: number;
  /** Moves with each refresh: a read that began before one isn't kept (it may predate a task). */
  generation: number;
}

export class RefineRunsSeen {
  private readonly projects = new Map<string, Seen>();

  constructor(
    private readonly runStore: Pick<RunStore, "listForTicket" | "listEndedBetween">,
    private readonly now: () => Date,
  ) {}

  /**
   * Brings the project's entries up to date before a dispatch reads them: drops each ticket with
   * a task in `active` or a refine task ended since the last refresh. A failed read drops all.
   */
  async refresh(projectId: string, active: readonly Run[]): Promise<void> {
    const at = this.now().getTime();
    const seen = this.projects.get(projectId);
    if (!seen || at - seen.startedAt >= REFINE_RUNS_MAX_AGE_MS) {
      this.keep(projectId, { byTicket: new Map(), checkedAt: at, startedAt: at, generation: 0 });
      return;
    }
    try {
      const { runs, complete } = await this.runStore.listEndedBetween(
        projectId,
        new Date(seen.checkedAt - REFINE_RUNS_OVERLAP_MS).toISOString(),
        new Date(at).toISOString(),
        REFINE_RUNS_ENDED_LIMIT,
      );
      if (!complete) seen.byTicket.clear();
      for (const r of runs) if (r.step === "refine" && r.ticketId) seen.byTicket.delete(r.ticketId);
    } catch (err) {
      seen.byTicket.clear();
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "ended agent tasks not read; refine tasks read ticket by ticket",
          component: "refine-dispatch",
          projectId,
          error: String(err).slice(0, 300),
        }),
      );
    }
    for (const r of active) if (r.ticketId) seen.byTicket.delete(r.ticketId);
    seen.checkedAt = at;
    seen.generation += 1;
    this.keep(projectId, seen);
  }

  /** The ticket's refine tasks, newest first, as `RunStore.listForTicket(..., "refine")`. */
  async forTicket(projectId: string, ticketId: string): Promise<readonly Run[]> {
    const seen = this.projects.get(projectId);
    const held = seen?.byTicket.get(ticketId);
    if (held) return held;
    const generation = seen?.generation;
    const refines = await this.runStore.listForTicket(projectId, ticketId, "refine");
    // A refresh while this read ran may have passed a task the read missed: don't keep it.
    if (seen && this.projects.get(projectId) === seen && seen.generation === generation) {
      seen.byTicket.set(ticketId, refines);
    }
    return refines;
  }

  private keep(projectId: string, seen: Seen): void {
    this.projects.delete(projectId);
    this.projects.set(projectId, seen);
    if (this.projects.size > REFINE_RUNS_MAX_PROJECTS) {
      const oldest = this.projects.keys().next().value;
      if (oldest !== undefined) this.projects.delete(oldest);
    }
  }
}
