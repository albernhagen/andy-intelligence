import {
  ACTIVE_RUN_STATUSES,
  MAX_COSTED_TICKETS,
  type CostTotals,
  type Run,
  type RunPatch,
  type RunStore,
  type StoredTicketCost,
  type TicketCostBuild,
  type TicketCostStore,
} from "@andy/contracts";
import { costTotals } from "./cost";

/**
 * Stored cost totals per ticket (AI-455, ADR-0183). The agent tasks stay the source: a ticket's
 * record is rewritten from its tasks each time one ends, and a project's records are built once
 * from its past tasks the first time they are read. Roll-ups (an epic, later a milestone or the
 * board) then read one bounded list per project instead of every task.
 */

/**
 * Ended agent tasks the one-time build reads (ADR-0028), newest first. The run store counts
 * other projects' tasks toward it; past it the build is marked incomplete.
 */
export const MAX_COST_BUILD_RUNS = 5_000;
/** Records the build writes at once. */
const BUILD_WRITES_AT_ONCE = 20;
/** How long an instance waits after a failed build before it tries that project again. */
export const BUILD_RETRY_MS = 60_000;
/**
 * Tickets with no stored record that one roll-up totals from their own tasks, when the stored
 * totals may be missing some (ADR-0028): one task-list read and one write each.
 */
export const MAX_COST_FILLS = 50;
/**
 * How long an instance reuses a total it filled (ADR-0028). A project past `MAX_COSTED_TICKETS`
 * never lists some records, so without this each read would total the same tickets again.
 */
export const FILL_REUSE_MS = 5 * 60_000;
/** Filled totals an instance remembers; past it the oldest are forgotten. */
const MAX_REMEMBERED_FILLS = 5_000;
const EPOCH = "1970-01-01T00:00:00.000Z";
/**
 * How long an instance keeps a project's records and fetches only the changed ones (AI-957):
 * Now, the roadmap and the board re-read every record (about 150 for AI) on every change.
 * Past it, the whole list is read again, as the ticket snapshot does.
 */
export const COST_FULL_READ_MS = 6 * 60 * 60_000;
/** Read back past the last read, for writes stamped before it that committed after (AI-957). */
export const COST_OVERLAP_MS = 60_000;
/** Changed records one refresh reads (ADR-0028); past it, the whole list is read instead. */
export const MAX_COST_CHANGES = 500;

interface KeptCosts {
  byTicket: Map<string, StoredTicketCost>;
  build: TicketCostBuild;
  /** When the last read of this project started. */
  readAt: number;
  /** When the last whole-list read started. */
  fullAt: number;
}

export interface ProjectCosts {
  /** Totals by ticket id; a ticket with no finished agent task has no entry. */
  byTicket: ReadonlyMap<string, CostTotals>;
  /** False when some tickets or older tasks may be missing: a read cap was reached. */
  complete: boolean;
}

/** What a caller with no cost store reads: nothing, and not complete. */
export const NO_STORED_COSTS: ProjectCosts = { byTicket: new Map(), complete: false };

/** Reads the stored totals of some of a project's tickets; REST and MCP pass the same service. */
export type CostsOfTickets = (
  projectId: string,
  ticketIds: readonly string[],
) => Promise<ProjectCosts>;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "ticket-costs", ...fields }));
}

export class TicketCosts {
  constructor(
    private readonly store: TicketCostStore,
    private readonly runs: Pick<RunStore, "listForTicket" | "listEndedBetween">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Builds under way on this instance, by project: readers that arrive meanwhile share one. */
  private readonly building = new Map<string, Promise<void>>();
  /** When this instance's last build of a project failed. */
  private readonly failedAt = new Map<string, number>();
  /** Each built project's records as last read here, refreshed by changes only (AI-957). */
  private readonly kept = new Map<string, KeptCosts>();
  /** Totals this instance filled, by project and ticket, with when: reused for `FILL_REUSE_MS`. */
  private readonly filled = new Map<string, { totals: CostTotals; at: number }>();

  /**
   * Rewrites the ticket's record from all its tasks. Never throws: the task has already ended,
   * and the next task to end on the ticket rewrites the record again.
   */
  async record(run: Pick<Run, "id" | "projectId" | "ticketId">): Promise<void> {
    if (!run.ticketId) return;
    try {
      this.filled.delete(fillKey(run.projectId, run.ticketId));
      const runs = await this.runs.listForTicket(run.projectId, run.ticketId);
      await this.store.put(run.projectId, run.ticketId, costTotals(runs));
    } catch (err) {
      log("ERROR", "ticket cost not stored; the ticket's next ended task stores it", {
        runId: run.id,
        projectId: run.projectId,
        ticketId: run.ticketId,
        error: String(err),
      });
    }
  }

  /** The project's stored totals, building them from its past tasks the first time. */
  async forProject(projectId: string): Promise<ProjectCosts> {
    const kept = await this.refresh(projectId);
    if (kept) return costsOf(kept);
    const startedAt = this.now().getTime();
    let [costs, build] = await this.read(projectId);
    if (!build && (await this.buildOnce(projectId))) [costs, build] = await this.read(projectId);
    if (build) {
      const byTicket = new Map(costs.map((c) => [c.ticketId, c]));
      const next = { byTicket, build, readAt: startedAt, fullAt: startedAt };
      this.kept.set(projectId, next);
      return costsOf(next);
    }
    return { byTicket: new Map(costs.map((c) => [c.ticketId, c])), complete: false };
  }

  /**
   * The kept records with the changes since the last read merged in, or null when the whole
   * list must be read: none kept, an incomplete build, kept too long, too many changes, or the
   * read failed.
   */
  private async refresh(projectId: string): Promise<KeptCosts | null> {
    const kept = this.kept.get(projectId);
    const at = this.now().getTime();
    // An incomplete build can be completed by another instance: read the marker again.
    if (!kept?.build.complete || at - kept.fullAt >= COST_FULL_READ_MS) return null;
    try {
      const since = new Date(kept.readAt - COST_OVERLAP_MS).toISOString();
      const changed = await this.store.listUpdatedSince(projectId, since, MAX_COST_CHANGES);
      if (!changed.complete) return null;
      for (const c of changed.costs) kept.byTicket.set(c.ticketId, c);
      kept.readAt = at;
      return kept;
    } catch (err) {
      log("WARNING", "changed ticket costs not read; reading them all", {
        projectId,
        error: String(err),
      });
      return null;
    }
  }

  /**
   * The stored totals of `ticketIds`. When the project's totals may be missing some (a read cap
   * was reached, or the build failed), each asked ticket with no record is totalled from its own
   * tasks and stored, at most `MAX_COST_FILLS` a call, so an incomplete project still gives exact
   * figures for what is asked and fills in over time. `complete` is then about these tickets.
   */
  async forTickets(projectId: string, ticketIds: readonly string[]): Promise<ProjectCosts> {
    const all = await this.forProject(projectId);
    if (all.complete) return all;
    const byTicket = new Map(all.byTicket);
    const at = this.now().getTime();
    const missing: string[] = [];
    for (const id of new Set(ticketIds)) {
      if (byTicket.has(id)) continue;
      const known = this.filled.get(fillKey(projectId, id));
      if (known && at - known.at < FILL_REUSE_MS) byTicket.set(id, known.totals);
      else missing.push(id);
    }
    let filled = 0;
    try {
      for (const ticketId of missing.slice(0, MAX_COST_FILLS)) {
        const totals = costTotals(await this.runs.listForTicket(projectId, ticketId));
        // A ticket with no finished task is stored too, so the next read doesn't look again.
        // A put the store drops is older than the stored record (a task ended meanwhile): this
        // read still shows it, but it is not reused.
        const stored = await this.store.put(projectId, ticketId, totals);
        byTicket.set(ticketId, totals);
        if (stored) this.remember(projectId, ticketId, totals, at);
        filled++;
      }
    } catch (err) {
      log("ERROR", "missing ticket costs not filled; the next read tries again", {
        projectId,
        error: String(err),
      });
    }
    return { byTicket, complete: filled === missing.length };
  }

  /**
   * Runs the build unless this instance is already running it for the project (the caller then
   * waits for that one) or it failed here less than `BUILD_RETRY_MS` ago (the caller reads what
   * is stored). Returns whether a build ran. Each instance may build once: the builds write the
   * same records.
   */
  private async buildOnce(projectId: string): Promise<boolean> {
    const failed = this.failedAt.get(projectId);
    if (failed !== undefined && this.now().getTime() - failed < BUILD_RETRY_MS) return false;
    let running = this.building.get(projectId);
    if (!running) {
      running = this.build(projectId).finally(() => this.building.delete(projectId));
      this.building.set(projectId, running);
    }
    await running;
    return true;
  }

  private remember(projectId: string, ticketId: string, totals: CostTotals, at: number): void {
    if (this.filled.size >= MAX_REMEMBERED_FILLS) {
      // A Map keeps insertion order: the first key is the oldest.
      for (const key of this.filled.keys()) {
        this.filled.delete(key);
        break;
      }
    }
    this.filled.set(fillKey(projectId, ticketId), { totals, at });
  }

  private read(projectId: string) {
    return Promise.all([
      this.store.list(projectId, MAX_COSTED_TICKETS),
      this.store.getBuild(projectId),
    ]);
  }

  /**
   * Totals every ended task of the project, grouped by ticket, and marks the project built.
   * Safe to run twice or beside `record`: a put that counts fewer finished tasks than the stored
   * record is dropped by the store. A failure is logged and leaves the project unbuilt: this
   * read reports incomplete, and a read after `BUILD_RETRY_MS` tries again.
   */
  private async build(projectId: string): Promise<void> {
    try {
      const { runs, complete } = await this.runs.listEndedBetween(
        projectId,
        EPOCH,
        this.now().toISOString(),
        MAX_COST_BUILD_RUNS,
      );
      const byTicket = new Map<string, Run[]>();
      for (const run of runs) {
        if (!run.ticketId) continue;
        byTicket.set(run.ticketId, [...(byTicket.get(run.ticketId) ?? []), run]);
      }
      const entries = [...byTicket].slice(0, MAX_COSTED_TICKETS);
      for (let i = 0; i < entries.length; i += BUILD_WRITES_AT_ONCE) {
        await Promise.all(
          entries
            .slice(i, i + BUILD_WRITES_AT_ONCE)
            .map(([ticketId, ticketRuns]) =>
              this.store.put(projectId, ticketId, costTotals(ticketRuns)),
            ),
        );
      }
      const all = complete && byTicket.size <= MAX_COSTED_TICKETS;
      await this.store.markBuilt(projectId, all);
      this.failedAt.delete(projectId);
      log(all ? "INFO" : "WARNING", "ticket costs built from past agent tasks", {
        projectId,
        tickets: entries.length,
        runs: runs.length,
        complete: all,
      });
    } catch (err) {
      this.failedAt.set(projectId, this.now().getTime());
      log("ERROR", "ticket costs not built; a read in a minute tries again", {
        projectId,
        error: String(err),
      });
    }
  }
}

function costsOf(kept: KeptCosts): ProjectCosts {
  return {
    byTicket: new Map(kept.byTicket),
    complete: kept.byTicket.size < MAX_COSTED_TICKETS && kept.build.complete,
  };
}

function fillKey(projectId: string, ticketId: string): string {
  return `${encodeURIComponent(projectId)}|${encodeURIComponent(ticketId)}`;
}

/** Run fields whose change can move a ticket's totals. */
const COST_FIELDS = ["status", "costUsd", "usage"] as const satisfies readonly (keyof RunPatch)[];

/**
 * The run store with each write that ends a ticket's task, or changes an ended task's cost,
 * followed by `record`. Wrapping the store covers every way a task ends (its report, the
 * watchdog, a cancel, a failed start) without each caller remembering to.
 *
 * It also gives an ended task with no `endedAt` one: the one-time build finds past tasks by
 * `endedAt` (`listEndedBetween`), so a task ended without it would be counted by `record` and
 * missed by the build. Every caller sets it today; this keeps a later one from breaking that.
 */
export function recordCostsOnRunEnd(
  runs: RunStore,
  costs: Pick<TicketCosts, "record">,
  now: () => Date = () => new Date(),
): RunStore {
  return new Proxy(runs, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop !== "update") return (value as (...args: unknown[]) => unknown).bind(target);
      return async (...args: Parameters<RunStore["update"]>) => {
        let run = await target.update(...args);
        if (!ACTIVE_RUN_STATUSES.includes(run.status) && !run.endedAt) {
          log("WARNING", "agent task ended with no endedAt; set to now", { runId: run.id });
          run = await target.update(run.id, { endedAt: now().toISOString() }, [run.status]);
        }
        const touched = COST_FIELDS.some((f) => args[1][f] !== undefined);
        if (touched && !ACTIVE_RUN_STATUSES.includes(run.status)) await costs.record(run);
        return run;
      };
    },
  });
}
