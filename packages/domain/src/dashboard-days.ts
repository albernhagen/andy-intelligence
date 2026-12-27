import {
  ACTIVE_RUN_STATUSES,
  DASHBOARD_EXPENSIVE_RUNS,
  DashboardSize,
  RunStep,
  type DashboardCost,
  type DashboardDayStore,
  type Run,
  type RunPatch,
  type PrOutcomeStore,
  type RunDayOutcomes,
  type RunStore,
  type StoredDashboardRun,
  type StoredPrOutcome,
  type StoredRunDay,
  type Ticket,
  isDirtyRunDay,
} from "@andy/contracts";

/**
 * Stored agent-task figures per project and UTC day (AI-624, ADR-0227). The agent tasks stay
 * the source: a task that ends or changes marks its day's record dirty (one small write), and a
 * dashboard read rebuilds each dirty or missing day of its window from that day's ended tasks.
 * The dashboards then sum one small record per day into weeks, however many tasks ran.
 */

/**
 * Ended agent tasks one day's rebuild reads (ADR-0028). The run store counts other projects'
 * tasks toward it; past it the day's record says incomplete and its figures partial.
 */
export const MAX_DAY_RUNS = 2_000;
/**
 * Days one dashboard read rebuilds (ADR-0028): the tolerance review's 13 weeks (AI-1250), up to
 * 91 days on a Sunday, which also covers the factory trend's 12 weeks (AI-942), and a few dirty
 * days. Past it the rest keep their stale record or none, and the figures say partial until a
 * later read rebuilds them. At 90, a Sunday's first review read was always partial (AI-1279).
 */
export const MAX_DAY_FILLS = 98;
/** Days rebuilt at once on a dashboard read. */
const FILLS_AT_ONCE = 10;
/** How long an instance waits after a failed rebuild before it rebuilds that project again. */
export const FILL_RETRY_MS = 60_000;

export const DAY_MS = 24 * 3_600_000;

/** The run fields the figures use; the rest (prompt, summary, plan) is dropped after the read. */
export type DashboardRunInput = Pick<
  Run,
  | "id"
  | "projectId"
  | "ticketId"
  | "step"
  | "status"
  | "startedAt"
  | "endedAt"
  | "costUsd"
  | "costIsEstimate"
  | "usage"
  | "quotaDelta"
  | "metrics"
  | "verifyTicketIds"
  | "stoppedAtCap"
  | "failure"
  | "outcome"
>;

/** 00:00 UTC of the day holding `iso`. */
export function dayStartOf(iso: string): string {
  const t = new Date(iso);
  return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())).toISOString();
}

/**
 * One project's record for one day from that day's ended tasks. Pure. Sizes come from
 * `ticketsById` as they are now; a task's ticket that later changes size keeps the old one until
 * the day is rewritten.
 */
export function runDayTotals(input: {
  projectId: string;
  day: string;
  runs: readonly DashboardRunInput[];
  ticketsById: ReadonlyMap<string, Pick<Ticket, "size">>;
  readAt: string;
  complete: boolean;
  /**
   * AI-626: PRs linked to a ticket that merged this day. When any, CI green on the first try and
   * review blockers count them, whoever opened them; otherwise (days before AI-626) the agent
   * tasks' own metrics.
   */
  mergedPrs?: readonly Pick<StoredPrOutcome, "ciFailed" | "reviewFailures">[];
}): StoredRunDay {
  const from = Date.parse(input.day);
  const runs = input.runs.filter((r) => {
    if (ACTIVE_RUN_STATUSES.includes(r.status) || !r.endedAt) return false;
    const t = Date.parse(r.endedAt);
    return t >= from && t < from + DAY_MS;
  });
  const prs = input.mergedPrs ?? [];
  const metrics = runs.flatMap((r) => (r.metrics ? [r.metrics] : []));
  const known = metrics.filter((m) => m.ciGreenFirstTry !== null);
  const fromPrs = prs.length > 0;
  const sizeOf = (r: DashboardRunInput): DashboardSize =>
    (r.ticketId ? input.ticketsById.get(r.ticketId)?.size : null) ?? "unsized";
  return {
    projectId: input.projectId,
    day: input.day,
    readAt: input.readAt,
    dirtyAt: null,
    complete: input.complete,
    ciGreenFirstTry: fromPrs
      ? { green: prs.filter((p) => !p.ciFailed).length, known: prs.length }
      : {
          green: known.filter((m) => m.ciGreenFirstTry === true).length,
          known: known.length,
        },
    reviewBlockers: fromPrs
      ? prs.reduce((n, p) => n + p.reviewFailures.length, 0)
      : metrics.reduce((n, m) => n + (m.reviewBlockers ?? 0), 0),
    cost: costOf(runs),
    byStep: RunStep.options.map((step) => ({
      step,
      ...costOf(runs.filter((r) => r.step === step)),
    })),
    bySize: DashboardSize.options.map((size) => ({
      size,
      ...costOf(runs.filter((r) => sizeOf(r) === size)),
    })),
    agentMinutes: agentMinutes(runs),
    failedByCause: failedByCause(runs),
    outcomes: dayOutcomes(runs, prs.length),
    expensiveRuns: costliest(runs.flatMap(storedRun)),
  };
}

/** AI-1060: minutes the tasks ran, start to end, to 0.1; a task with no start adds none. */
export function agentMinutes(
  runs: readonly Pick<DashboardRunInput, "startedAt" | "endedAt">[],
): number {
  let ms = 0;
  for (const r of runs) {
    if (!r.startedAt || !r.endedAt) continue;
    ms += Math.max(0, Date.parse(r.endedAt) - Date.parse(r.startedAt));
  }
  return round(ms / 60_000, 1);
}

/**
 * AI-1067: the day's PR outcomes. An agent task's PR merged when the gate recorded any outcome
 * but `failed` (closed unmerged); its hand commits count only once the gate counted them.
 */
export function dayOutcomes(
  runs: readonly Pick<DashboardRunInput, "outcome" | "metrics">[],
  mergedPrs: number,
): RunDayOutcomes {
  const merged = runs.filter(
    (r) => r.outcome !== null && r.outcome !== "failed" && r.metrics?.andyCommits != null,
  );
  return {
    mergedPrs,
    agentPrsMerged: merged.length,
    agentPrsNoHandCommit: merged.filter((r) => r.metrics?.andyCommits === 0).length,
    reverts: runs.filter((r) => r.outcome === "reverted").length,
  };
}

/** AI-942: the failed tasks by failure cause; `unknown` when a task recorded none. */
export function failedByCause(
  runs: readonly Pick<DashboardRunInput, "status" | "failure">[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of runs) {
    if (r.status !== "failed") continue;
    const cause = r.failure?.cause ?? "unknown";
    counts[cause] = (counts[cause] ?? 0) + 1;
  }
  return counts;
}

/** Several records summed: a week, across projects, or a window. Pure. */
export function sumRunDays(days: readonly StoredRunDay[]): {
  ciGreenFirstTry: { green: number; known: number };
  reviewBlockers: number;
  cost: DashboardCost;
  byStep: StoredRunDay["byStep"];
  bySize: StoredRunDay["bySize"];
  expensiveRuns: StoredDashboardRun[];
} {
  return {
    ciGreenFirstTry: {
      green: days.reduce((n, w) => n + w.ciGreenFirstTry.green, 0),
      known: days.reduce((n, w) => n + w.ciGreenFirstTry.known, 0),
    },
    reviewBlockers: days.reduce((n, w) => n + w.reviewBlockers, 0),
    cost: addCosts(days.map((w) => w.cost)),
    byStep: RunStep.options.map((step) => ({
      step,
      ...addCosts(days.flatMap((w) => w.byStep.filter((b) => b.step === step))),
    })),
    bySize: DashboardSize.options.map((size) => ({
      size,
      ...addCosts(days.flatMap((w) => w.bySize.filter((b) => b.size === size))),
    })),
    expensiveRuns: costliest(days.flatMap((w) => w.expensiveRuns)),
  };
}

const knownCost = (r: DashboardRunInput): r is DashboardRunInput & { costUsd: number } =>
  r.usage !== null && r.costUsd !== null;

/** The task as a costliest-list entry; none when its cost is unknown or it hasn't ended. */
const storedRun = (r: DashboardRunInput): StoredDashboardRun[] =>
  knownCost(r) && r.endedAt
    ? [
        {
          id: r.id,
          projectId: r.projectId,
          ticketId: r.ticketId,
          verifyTicketIds: r.verifyTicketIds,
          step: r.step,
          costUsd: r.costUsd,
          costIsEstimate: r.costIsEstimate,
          endedAt: r.endedAt,
        },
      ]
    : [];

function costliest(runs: readonly StoredDashboardRun[]): StoredDashboardRun[] {
  return [...runs]
    .sort((a, b) => b.costUsd - a.costUsd || b.endedAt.localeCompare(a.endedAt))
    .slice(0, DASHBOARD_EXPENSIVE_RUNS);
}

const NO_COST: DashboardCost = {
  runs: 0,
  unknownCostRuns: 0,
  noUsageRuns: 0,
  priceUnknownRuns: 0,
  estimatedCostUsd: 0,
  tokensIn: 0,
  tokensOut: 0,
  turns: 0,
  cappedTurns: 0,
  quotaDelta: { "5h": null, weekly: null },
};

function costOf(runs: readonly DashboardRunInput[]): DashboardCost {
  return addCosts(
    runs.map((r) => {
      const known = knownCost(r);
      return {
        runs: 1,
        unknownCostRuns: known ? 0 : 1,
        noUsageRuns: !known && r.usage === null ? 1 : 0,
        priceUnknownRuns: !known && r.usage !== null ? 1 : 0,
        estimatedCostUsd: known ? r.costUsd : 0,
        tokensIn: r.usage
          ? r.usage.inputTokens + r.usage.cacheReadTokens + r.usage.cacheWriteTokens
          : 0,
        tokensOut: r.usage?.outputTokens ?? 0,
        turns: r.usage?.turns ?? 0,
        cappedTurns: r.stoppedAtCap === true ? 1 : 0,
        quotaDelta: { "5h": r.quotaDelta?.["5h"] ?? null, weekly: r.quotaDelta?.weekly ?? null },
      };
    }),
  );
}

function addCosts(costs: readonly DashboardCost[]): DashboardCost {
  const total = structuredClone(NO_COST);
  for (const c of costs) {
    total.runs += c.runs;
    total.unknownCostRuns += c.unknownCostRuns;
    total.noUsageRuns += c.noUsageRuns;
    total.priceUnknownRuns += c.priceUnknownRuns;
    total.estimatedCostUsd += c.estimatedCostUsd;
    total.tokensIn += c.tokensIn;
    total.tokensOut += c.tokensOut;
    total.turns += c.turns;
    total.cappedTurns += c.cappedTurns;
    total.quotaDelta = {
      "5h": addPct(total.quotaDelta["5h"], c.quotaDelta["5h"]),
      weekly: addPct(total.quotaDelta.weekly, c.quotaDelta.weekly),
    };
  }
  total.estimatedCostUsd = round(total.estimatedCostUsd, 6);
  return total;
}

const addPct = (total: number | null, delta: number | null) =>
  delta === null ? total : round((total ?? 0) + delta, 1);

export const round = (n: number, decimals: number) => {
  const f = 10 ** decimals;
  return Math.round(n * f) / f;
};

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "dashboard-days", ...fields }));
}

/** A project's tickets by id, for sizes; the dashboards' and the recorder's source of tickets. */
export type TicketsOf = (projectId: string) => Promise<readonly Ticket[]>;

export class DashboardRunDays {
  /** Rebuilds under way on this instance, by project and day: readers that arrive share one. */
  private readonly building = new Map<string, Promise<StoredRunDay>>();
  /** When this instance's last rebuild of a project failed. */
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly store: DashboardDayStore,
    private readonly runs: Pick<RunStore, "listEndedBetween">,
    private readonly tickets: TicketsOf,
    private readonly now: () => Date = () => new Date(),
    /** AI-626: merged PRs' check outcomes; absent, the agent tasks' own metrics. */
    private readonly prs: Pick<PrOutcomeStore, "listMergedBetween"> | null = null,
  ) {}

  /** Marks the day holding `at` dirty (AI-626: a PR merged then). Throws on a store failure. */
  async markDay(projectId: string, at: string): Promise<void> {
    await this.store.markDirty(projectId, dayStartOf(at), this.now().toISOString());
  }

  /**
   * Marks the day the task ended in dirty: one small write, no read. Never throws: the task has
   * already changed; a missed mark leaves that day's record stale until another task of the day
   * ends.
   */
  async record(run: Pick<Run, "id" | "projectId" | "endedAt">): Promise<void> {
    if (!run.endedAt) return;
    try {
      await this.store.markDirty(run.projectId, dayStartOf(run.endedAt), this.now().toISOString());
    } catch (err) {
      log("ERROR", "dashboard day not marked dirty; the day's next ended task marks it", {
        runId: run.id,
        projectId: run.projectId,
        error: String(err),
      });
    }
  }

  /**
   * The project's records from `from` (00:00 UTC) to `to`, rebuilding each missing or dirty one
   * from its tasks, at most `MAX_DAY_FILLS`, the newest first. `complete` is false when a day
   * is still missing, dirty or over the task cap.
   */
  async forDays(
    projectId: string,
    from: Date,
    to: Date,
  ): Promise<{ days: StoredRunDay[]; complete: boolean }> {
    const asked: string[] = [];
    for (let t = from.getTime(); t <= to.getTime(); t += DAY_MS) {
      asked.push(new Date(t).toISOString());
    }
    const byDay = new Map(
      (await this.store.list(projectId, asked)).map((d) => [d.day, d] as const),
    );
    const stale = asked
      .filter((d) => {
        const record = byDay.get(d);
        // AI-1060, AI-942, AI-1067: a record from before agent minutes, failure causes or
        // outcomes were stored is rebuilt once.
        return !record || !isCurrent(record);
      })
      .reverse();
    const failed = this.failedAt.get(projectId);
    const waiting = failed !== undefined && this.now().getTime() - failed < FILL_RETRY_MS;
    const rebuild = waiting ? [] : stale.slice(0, MAX_DAY_FILLS);
    try {
      for (let i = 0; i < rebuild.length; i += FILLS_AT_ONCE) {
        const batch = rebuild.slice(i, i + FILLS_AT_ONCE);
        for (const record of await Promise.all(batch.map((d) => this.rebuildOnce(projectId, d)))) {
          byDay.set(record.day, record);
        }
      }
      this.failedAt.delete(projectId);
    } catch (err) {
      this.failedAt.set(projectId, this.now().getTime());
      log("ERROR", "dashboard days not rebuilt; a read in a minute tries again", {
        projectId,
        error: String(err),
      });
    }
    const days = [...byDay.values()];
    return {
      days,
      complete: days.length === asked.length && days.every((d) => d.complete && isCurrent(d)),
    };
  }

  /** Shares a rebuild of the same project and day already under way on this instance. */
  private rebuildOnce(projectId: string, day: string): Promise<StoredRunDay> {
    const key = `${projectId}|${day}`;
    let running = this.building.get(key);
    if (!running) {
      running = this.rebuild(projectId, day).finally(() => this.building.delete(key));
      this.building.set(key, running);
    }
    return running;
  }

  /** Reads the day's ended tasks, stores their record and returns it (stored or not). */
  private async rebuild(projectId: string, day: string): Promise<StoredRunDay> {
    const readAt = this.now().toISOString();
    const to = new Date(Date.parse(day) + DAY_MS - 1).toISOString();
    const [ended, tickets, merged] = await Promise.all([
      this.runs.listEndedBetween(projectId, day, to, MAX_DAY_RUNS),
      this.tickets(projectId),
      this.prs?.listMergedBetween(projectId, day, to, MAX_DAY_RUNS) ?? null,
    ]);
    const record = runDayTotals({
      projectId,
      day,
      runs: ended.runs,
      ticketsById: new Map(tickets.map((t) => [t.id, t])),
      readAt,
      complete: ended.complete && (merged?.complete ?? true),
      mergedPrs: merged?.outcomes.filter((o) => o.ticketKey !== null) ?? [],
    });
    await this.store.put(record);
    return record;
  }
}

/** Not dirty, and written after every field the figures read was stored. */
const isCurrent = (d: StoredRunDay) =>
  !isDirtyRunDay(d) && d.agentMinutes !== null && d.failedByCause !== null && d.outcomes !== null;

/** Run fields whose change can move a day's figures (AI-1067: a revert sets only `outcome`). */
const WEEK_FIELDS = [
  "status",
  "failure",
  "costUsd",
  "usage",
  "metrics",
  "quotaDelta",
  "outcome",
] as const satisfies readonly (keyof RunPatch)[];

/**
 * The run store with each write that ends a task, or changes an ended task's figures, followed
 * by `record` (marks the day dirty). Wrapping the store covers every way a task ends (report, watchdog, cancel, failed
 * start) and the gate's later metrics, without each caller remembering to.
 */
export function recordDaysOnRunEnd(
  runs: RunStore,
  days: Pick<DashboardRunDays, "record">,
): RunStore {
  return new Proxy(runs, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (prop !== "update") return (value as (...args: unknown[]) => unknown).bind(target);
      return async (...args: Parameters<RunStore["update"]>) => {
        const run = await target.update(...args);
        const touched = WEEK_FIELDS.some((f) => args[1][f] !== undefined);
        if (touched && !ACTIVE_RUN_STATUSES.includes(run.status)) await days.record(run);
        return run;
      };
    },
  });
}
