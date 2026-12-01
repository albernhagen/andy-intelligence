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
  summary: { cost?: CostTotals | null };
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
 * Reads a project's estimate model. Its own board is one read through the board's cache; only
 * when a size has too few samples there does it read the other projects' boards (the caller's
 * readable ones, at most `MAX_ESTIMATE_PROJECTS`, each through the same cache).
 */
export class CostEstimates {
  constructor(
    private readonly board: BoardSource,
    private readonly tracker: Pick<WorkTracker, "listProjects">,
  ) {}

  /**
   * `canRead` leaves out projects the caller may not read, so another project's costs never
   * shape an estimate for someone who can't see them. `tickets`: the project's board, when the
   * caller has already read it.
   */
  async model(
    projectId: string,
    canRead: (projectId: string) => Promise<boolean>,
    tickets?: readonly BoardTicket[],
  ): Promise<EstimateModel> {
    const own = sizeSamples(tickets ?? (await this.board.tickets(projectId)));
    if (SIZES.every((s) => own[s].length >= MIN_ESTIMATE_SAMPLES)) return estimateModel(own);
    const others = [...(await this.tracker.listProjects())]
      .filter((p) => p.id !== projectId)
      .sort((a, b) => a.key.localeCompare(b.key));
    const allowed = await Promise.all(others.map((p) => canRead(p.id)));
    const readable = others.filter((_, i) => allowed[i]).slice(0, MAX_ESTIMATE_PROJECTS);
    const boards = await Promise.all(readable.map((p) => this.board.tickets(p.id)));
    return estimateModel(
      own,
      boards.reduce((all, b) => merge(all, sizeSamples(b)), own),
    );
  }
}
