import {
  Stage as StageSchema,
  compareRanks,
  notFound,
  type BoardTicket,
  type CostTotals,
  type Project,
  type Run,
  type RunStore,
  type Stage,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";

import type { ProjectReadCache } from "./project-versions";
import type { TicketSnapshots } from "./ticket-snapshots";
import { NO_STORED_COSTS, type ProjectCosts, type TicketCosts } from "./ticket-costs";
import { resolveWorker } from "./worker";
import { epicOf } from "./overrides";
import { urgentFirst } from "./urgent";

/** Stages whose cards show a pull request; Backlog, Ready and Done ones skip the history read. */
export const PR_STAGES: readonly Stage[] = ["in_progress", "ready_for_review"];

/**
 * Cap on pull request reads per board request (ADR-0028): one per card in `PR_STAGES`, reading
 * only that card's `pr_linked` events. Cards past it show no PR. A board with more work in flight than this is not a board Andy can read anyway.
 */
export const MAX_PR_LOOKUPS = 50;

/**
 * The board's tickets with what each card shows (AI-28: Board v2): open questions, the run in
 * flight, the latest pull request. A fixed number of reads per board (tickets, open questions,
 * active runs) plus one PR link read per card in `PR_STAGES`, so the UI makes one request, not
 * one per card. With the cost service, each ticket's stored cost totals too (AI-456, ADR-0183):
 * one list read and one marker read per project, behind the same cache. With the read cache, a poll while nothing changed reads only the project's
 * version (AI-222); with the snapshots too, a poll after a write reads only the changed tickets
 * (AI-317).
 */
export class BoardReader {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly runs: RunStore,
    /** AI-222: with it, an unchanged board (same project version) is one document read. */
    private readonly cache: ProjectReadCache | null = null,
    /** AI-317: with it (and the cache), a changed board reads only the changed tickets. */
    private readonly snapshots: TicketSnapshots | null = null,
    /** AI-456: with it, each ticket's summary carries its stored cost totals. */
    private readonly costs: Pick<TicketCosts, "forTickets"> | null = null,
  ) {}

  /**
   * The stored totals of the board's tickets (epics have none of their own). A failed read costs
   * the cost line, never the board: every ticket then says its cost is missing.
   */
  private async costsOf(projectId: string, tickets: readonly Ticket[]): Promise<ProjectCosts> {
    if (!this.costs) return NO_STORED_COSTS;
    const ids = tickets.filter((t) => t.type !== "epic").map((t) => t.id);
    try {
      return await this.costs.forTickets(projectId, ids);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "board cost totals not read; cards show no cost",
          component: "board",
          projectId,
          error: String(err),
        }),
      );
      return NO_STORED_COSTS;
    }
  }

  async tickets(projectId: string): Promise<BoardTicket[]> {
    return this.cache
      ? this.cache.get(projectId, "board", (version) => this.read(projectId, version))
      : this.read(projectId);
  }

  private async read(projectId: string, version?: number): Promise<BoardTicket[]> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const [tickets, questions, active] = await Promise.all([
      this.snapshots && version !== undefined
        ? this.snapshots.tickets(projectId, version)
        : this.tracker.listTickets(projectId),
      this.tracker.listQuestions({ projectId, status: "open" }),
      this.runs.listActive(projectId),
    ]);

    const openQuestions = new Map<string, number>();
    for (const q of questions)
      openQuestions.set(q.ticketId, (openQuestions.get(q.ticketId) ?? 0) + 1);

    // listActive is newest first: the first run seen per ticket is its newest.
    const runs = new Map<string, Run>();
    for (const r of active) if (r.ticketId && !runs.has(r.ticketId)) runs.set(r.ticketId, r);

    const withPr = tickets
      .filter((t) => !t.archived && PR_STAGES.includes(t.stage))
      .slice(0, MAX_PR_LOOKUPS);
    const [prLinks, costs] = await Promise.all([
      Promise.all(
        withPr.map(
          async (t) => [t.id, await this.tracker.getLatestPullRequest(projectId, t.id)] as const,
        ),
      ),
      this.costsOf(projectId, tickets),
    ]);
    const prs = new Map(prLinks);

    return tickets.map((t) => {
      const run = runs.get(t.id);
      return {
        ...t,
        summary: {
          openQuestions: openQuestions.get(t.id) ?? 0,
          run: run
            ? {
                id: run.id,
                step: run.step,
                status: run.status,
                startedAt: run.startedAt,
                createdAt: run.createdAt,
                deadline: run.deadline,
                runnerWaitSince: run.runnerWaitSince,
              }
            : null,
          pullRequest: prs.get(t.id) ?? null,
          // AI-116: a child without its own pick takes its epic's.
          worker: resolveWorker(t, project, epicOf(t, tickets)),
          ...(this.costs && t.type !== "epic"
            ? {
                cost: cardCost(costs.byTicket.get(t.id)),
                costMissing: !costs.complete && !costs.byTicket.has(t.id),
              }
            : {}),
        },
      };
    });
  }
}

/** A card's cost: the six totals, or null when the ticket has no finished agent task. */
function cardCost(stored: CostTotals | undefined): CostTotals | null {
  if (!stored || stored.completedRuns === 0) return null;
  return {
    paidCostUsd: stored.paidCostUsd,
    subscriptionCostUsd: stored.subscriptionCostUsd,
    tokensIn: stored.tokensIn,
    tokensOut: stored.tokensOut,
    completedRuns: stored.completedRuns,
    unknownRuns: stored.unknownRuns,
  };
}

/** What a lane needs of a ticket; `urgent` is absent on older documents (not urgent). */
type LaneTicket = Pick<BoardTicket, "stage" | "rank" | "archived"> &
  Partial<Pick<BoardTicket, "urgent">>;

/** A board lane: one stage's tickets in rank order (AI-296). */
export interface BoardLane<T extends LaneTicket = BoardTicket> {
  stage: Stage;
  tickets: T[];
}

/**
 * The board's lanes in workflow order: the Cancelled lane only with `showArchived` (the board's
 * "Show cancelled and archived"), the Verifying lane only with `showVerifying`
 * (`showsVerifyingLane`). The web board and MCP `board` both use it (AI-296).
 */
export function boardStages(showArchived: boolean, showVerifying = true): Stage[] {
  return StageSchema.options.filter(
    (s) => (s !== "cancelled" || showArchived) && (s !== "verifying" || showVerifying),
  );
}

/**
 * Whether the board shows the Verifying lane (AI-181): for a project that deploys (ADR-0114), or
 * while a ticket is in it (e.g. after `deployKind` went back to `none`), so no card is hidden.
 */
export function showsVerifyingLane(
  project: Pick<Project, "deployKind"> | null | undefined,
  tickets: readonly Pick<Ticket, "stage">[],
): boolean {
  return (project?.deployKind ?? "none") !== "none" || tickets.some((t) => t.stage === "verifying");
}

/**
 * The tickets that get a card (AI-403): every type but `epic`. An epic's stage follows its
 * tickets (ADR-0164), so it shows as a group header instead, and lane counts leave it out. The
 * web board and MCP `board` both filter with it, so they can't drift.
 */
export function boardCards<T extends Pick<Ticket, "type">>(tickets: readonly T[]): T[] {
  return tickets.filter((t) => t.type !== "epic");
}

/** Whether a ticket shows on the board: archived ones only with `showArchived` (AI-15). */
export function onBoard(ticket: Pick<BoardTicket, "archived">, showArchived: boolean): boolean {
  return showArchived || !ticket.archived;
}

/**
 * The board's lanes, as the web board shows them (AI-296: Parity: the board, over MCP): each of
 * `boardStages` (or only `stage`), with the tickets `onBoard` in rank order. The web board groups
 * its cards with it too, so the two can't drift. AI-1150: Ready lists urgent tickets first, each
 * group in rank order, as the build dispatcher takes them; stored ranks are unchanged.
 */
export function boardLanes<T extends LaneTicket>(
  tickets: readonly T[],
  options: { stage?: Stage | undefined; showArchived?: boolean; showVerifying?: boolean } = {},
): BoardLane<T>[] {
  const showArchived = options.showArchived ?? false;
  const stages = options.stage
    ? [options.stage]
    : boardStages(showArchived, options.showVerifying ?? true);
  return stages.map((stage) => {
    const lane = tickets
      .filter((t) => t.stage === stage && onBoard(t, showArchived))
      .sort((a, b) => compareRanks(a.rank, b.rank));
    return { stage, tickets: stage === "ready" ? urgentFirst(lane, (t) => t) : lane };
  });
}
