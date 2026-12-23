import type { BoardTicket, CostTotals, Size, WorkTracker } from "@andy/contracts";
import { roundUsd, totalCostUsd } from "./cost";
import type { BoardSource } from "./work-list";

/**
 * Cost estimates for unfinished work (AI-457, epic AI-454): what a ticket of a size is likely to
 * cost, from what finished tickets of that size did cost. A pure calculation over the stored
 * totals the board read already carries (`summary.cost`, ADR-0183): no model call, nothing stored.
 *
 * A sample is a Done ticket with a size and a known cost. Its cost is paid dollars plus
 * subscription-equivalent dollars: what its agent tasks cost at API prices. A size's range is
 * the middle half of its samples (25th to 75th percentile), so one runaway ticket doesn't set
 * it. A size with fewer than `MIN_ESTIMATE_SAMPLES` in the project falls back to every project
 * the caller can read; still too few, and it has no estimate.
 */

/** Finished tickets of a size needed before it gets a range. */
export const MIN_ESTIMATE_SAMPLES = 3;
/** Projects one fallback reads (ADR-0028), first by key, each through the board's read cache. */
export const MAX_ESTIMATE_PROJECTS = 50;

const SIZES: readonly Size[] = ["S", "M", "L"];

export interface SizeEstimate {
  /** 25th percentile of the samples' cost, in dollars at API prices. */
  lowUsd: number;
  /** 75th percentile. */
  highUsd: number;
  /** Finished tickets of this size the range comes from. */
  samples: number;
  /** `project`: this project's own tickets; `all`: every project the caller can read. */
  from: "project" | "all";
}

/** Each size's range, or null with too few finished tickets of that size. */
export type EstimateModel = Record<Size, SizeEstimate | null>;

export const NO_ESTIMATES: EstimateModel = { S: null, M: null, L: null };

/** What is left to spend on unfinished tickets (an epic's, a milestone's), as a range. */
export interface RemainingEstimate {
  remainingLowUsd: number;
  remainingHighUsd: number;
  /** Unfinished tickets the range covers. */
  estimatedTickets: number;
  /** Unfinished tickets with no estimate: no size, or too few finished tickets of their size. */
  unestimatedTickets: number;
}

export const NOTHING_REMAINING: RemainingEstimate = {
  remainingLowUsd: 0,
  remainingHighUsd: 0,
  estimatedTickets: 0,
  unestimatedTickets: 0,
};

type Costed = Pick<BoardTicket, "type" | "stage" | "size" | "archived"> & {
  summary: { cost?: CostTotals | null | undefined };
};

/** The costs of a list's samples, by size: Done tickets (not epics) with a size and a known cost. */
export function sizeSamples(tickets: readonly Costed[]): Record<Size, number[]> {
  const samples: Record<Size, number[]> = { S: [], M: [], L: [] };
  for (const t of tickets) {
    const cost = t.summary.cost;
    if (t.type === "epic" || t.stage !== "done" || !t.size || !cost) continue;
    // Any task with unknown cost would make the ticket look cheaper than it was.
    if (cost.completedRuns === 0 || cost.unknownRuns > 0) continue;
    samples[t.size].push(totalCostUsd(cost));
  }
  return samples;
}

/** The value at fraction `p` of sorted `values`, interpolated between neighbours. */
function percentile(sorted: readonly number[], p: number): number {
  const at = (sorted.length - 1) * p;
  const below = Math.floor(at);
  const above = Math.ceil(at);
  return sorted[below]! + (sorted[above]! - sorted[below]!) * (at - below);
}

function rangeOf(costs: readonly number[], from: SizeEstimate["from"]): SizeEstimate | null {
  if (costs.length < MIN_ESTIMATE_SAMPLES) return null;
  const sorted = [...costs].sort((a, b) => a - b);
  return {
    lowUsd: roundUsd(percentile(sorted, 0.25)),
    highUsd: roundUsd(percentile(sorted, 0.75)),
    samples: sorted.length,
    from,
  };
}

/**
 * Each size's range: from the project's own samples when it has enough, else from `all` (the
 * project's and every other readable project's together), else none. Pure.
 */
export function estimateModel(
  own: Record<Size, number[]>,
  all: Record<Size, number[]> | null = null,
): EstimateModel {
  const model = { ...NO_ESTIMATES };
  for (const size of SIZES) {
    model[size] = rangeOf(own[size], "project") ?? (all ? rangeOf(all[size], "all") : null);
  }
  return model;
}

const unfinished = (t: Pick<BoardTicket, "type" | "stage" | "archived">) =>
  t.type !== "epic" && !t.archived && t.stage !== "done" && t.stage !== "cancelled";

/**
 * An unfinished ticket's estimate: its size's range, or null (an epic, Done, Cancelled, archived,
 * no size, or too few finished tickets of its size).
 */
export function ticketEstimate(
  ticket: Pick<BoardTicket, "type" | "stage" | "size" | "archived">,
  model: EstimateModel,
): SizeEstimate | null {
  if (!unfinished(ticket) || !ticket.size) return null;
  return model[ticket.size];
}

/**
 * What is left to spend on `tickets`: each unfinished ticket's range less what it has already
 * spent, never below zero, summed. Tickets with no estimate are counted, not guessed.
 */
export function remainingEstimate(
  tickets: readonly Costed[],
  model: EstimateModel,
): RemainingEstimate {
  let low = 0;
  let high = 0;
  let estimated = 0;
  let unestimated = 0;
  for (const t of tickets) {
    if (!unfinished(t)) continue;
    const range = ticketEstimate(t, model);
    if (!range) {
      unestimated += 1;
      continue;
    }
    const spent = t.summary.cost ? totalCostUsd(t.summary.cost) : 0;
    low += Math.max(0, range.lowUsd - spent);
    high += Math.max(0, range.highUsd - spent);
    estimated += 1;
  }
  return {
    remainingLowUsd: roundUsd(low),
    remainingHighUsd: roundUsd(high),
    estimatedTickets: estimated,
    unestimatedTickets: unestimated,
  };
}

/** Sums epics' remaining estimates into a milestone's. */
export function sumRemaining(all: readonly RemainingEstimate[]): RemainingEstimate {
  return {
    remainingLowUsd: roundUsd(all.reduce((n, r) => n + r.remainingLowUsd, 0)),
    remainingHighUsd: roundUsd(all.reduce((n, r) => n + r.remainingHighUsd, 0)),
    estimatedTickets: all.reduce((n, r) => n + r.estimatedTickets, 0),
    unestimatedTickets: all.reduce((n, r) => n + r.unestimatedTickets, 0),
  };
}

function merge(a: Record<Size, number[]>, b: Record<Size, number[]>): Record<Size, number[]> {
  return { S: [...a.S, ...b.S], M: [...a.M, ...b.M], L: [...a.L, ...b.L] };
}

/**
 * A failed estimate read costs the estimates, never the read that wanted them: logged, then
 * no estimate. `component` names the caller (roadmap, MCP board).
 */
export async function estimatesOrNone(
  read: Promise<EstimateModel>,
  component: string,
  projectId: string,
): Promise<EstimateModel> {
  try {
    return await read;
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "ERROR",
        message: "cost estimates not read; none shown",
        component,
        projectId,
        error: String(err),
      }),
    );
    return NO_ESTIMATES;
  }
}

/** One call's estimates: the other projects' samples are read at most once, however many ask. */
export interface EstimatePool {
  /** `tickets`: the project's board, when the caller has already read it. */
  model(projectId: string, tickets?: readonly BoardTicket[]): Promise<EstimateModel>;
}

/**
 * Reads estimate models. A project's own board is one read through the board's cache; only when
 * a size has too few samples there does a pool read the other projects' boards: the caller's
 * readable ones, first by key, at most `MAX_ESTIMATE_PROJECTS` (ADR-0028), once per pool.
 */
export class CostEstimates {
  constructor(
    private readonly board: BoardSource,
    private readonly tracker: Pick<WorkTracker, "listProjects">,
  ) {}

  /**
   * A pool for one call (one roadmap, one board read, or every project's roadmap). `canRead`
   * leaves out projects the caller may not read, so another project's costs never shape an
   * estimate for someone who can't see them.
   */
  pool(canRead: (projectId: string) => Promise<boolean>): EstimatePool {
    let others: Promise<Map<string, Record<Size, number[]>>> | null = null;
    // Projects whose board this pool's callers already read: not read again.
    const known = new Map<string, Record<Size, number[]>>();
    const read = async () => {
      const all = [...(await this.tracker.listProjects())].sort((a, b) =>
        a.key.localeCompare(b.key),
      );
      // Asked in batches in key order, stopping once the cap is met, so the access checks are
      // bounded by how many projects are needed, not how many exist.
      const readable: string[] = [];
      for (let i = 0; i < all.length && readable.length < MAX_ESTIMATE_PROJECTS;) {
        const batch = all.slice(i, i + MAX_ESTIMATE_PROJECTS);
        i += batch.length;
        const allowed = await Promise.all(batch.map((p) => canRead(p.id)));
        readable.push(...batch.filter((_, j) => allowed[j]).map((p) => p.id));
      }
      const ids = readable.slice(0, MAX_ESTIMATE_PROJECTS);
      const samples = await Promise.all(
        ids.map(async (id) => known.get(id) ?? sizeSamples(await this.board.tickets(id))),
      );
      return new Map(ids.map((id, j) => [id, samples[j]!]));
    };
    return {
      model: async (projectId, tickets) => {
        const own = sizeSamples(tickets ?? (await this.board.tickets(projectId)));
        known.set(projectId, own);
        if (SIZES.every((s) => own[s].length >= MIN_ESTIMATE_SAMPLES)) return estimateModel(own);
        // A failed read is not kept, so the next project in the same call tries again.
        others ??= read().catch((err: unknown) => {
          others = null;
          throw err;
        });
        let all = own;
        for (const [id, samples] of await others) if (id !== projectId) all = merge(all, samples);
        return estimateModel(own, all);
      },
    };
  }

  /** One project's model, with a pool of its own. */
  model(
    projectId: string,
    canRead: (projectId: string) => Promise<boolean>,
    tickets?: readonly BoardTicket[],
  ): Promise<EstimateModel> {
    return this.pool(canRead).model(projectId, tickets);
  }
}
