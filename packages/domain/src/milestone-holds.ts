import {
  byMilestoneOrder,
  type Milestone,
  type MilestoneStore,
  type Project,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { milestoneDone, milestoneEpics, milestoneOf, topLevelOf } from "./milestones";

/**
 * The dispatch rule for milestones (ADR-0131, AI-306: M4.36): refine, build and night launch
 * start a ticket only when its milestone is approved or it has none. A ticket held back stays
 * where it is, with the reason. Fail closed: a milestone that can't be read, or a ticket whose
 * epic chain isn't fully loaded, holds the ticket.
 *
 * Milestones in order (AI-482, ADR-0194): with the project's `milestonesInOrder` on, a ticket in
 * an approved milestone also waits while an earlier approved milestone (roadmap order) isn't
 * done. Parked and not-reviewed milestones never hold later ones.
 */

/**
 * `list` is read only with milestones in order; a reader without it then holds (fail closed).
 * `listOpenReviews` (AI-483): the ids of the project's milestones whose review isn't marked done;
 * a reader without it holds nothing for reviews.
 */
export type MilestoneReader = Pick<MilestoneStore, "get"> &
  Partial<Pick<MilestoneStore, "list">> & {
    listOpenReviews?: (projectId: string) => Promise<readonly string[]>;
  };

/** Why a ticket waits for `done`, a finished milestone whose review isn't marked done (AI-483). */
export function milestoneReviewReason(done: Pick<Milestone, "name">): string {
  return `The review of milestone ${done.name} isn't marked done (milestones in order)`;
}

/** A milestone's tickets with that `milestoneId` (its top-level epics, and stray ids filtered). */
export type MilestoneEpicReader = (milestoneId: string) => Promise<readonly Ticket[]>;

/** The in-order rule's reads for a project, or null when its `milestonesInOrder` is off. */
export function milestoneOrderOf(
  project: Pick<Project, "id" | "milestonesInOrder">,
  tracker: Pick<WorkTracker, "listTickets">,
): MilestoneEpicReader | null {
  return project.milestonesInOrder
    ? (milestoneId) => tracker.listTickets(project.id, { milestoneId })
    : null;
}

const ORDER_UNREADABLE = "Milestone order can't be read";

/** Why a ticket in an approved milestone waits for `ahead`, an earlier one that isn't done. */
export function milestoneAheadReason(ahead: Pick<Milestone, "name">): string {
  return `Milestone ${ahead.name} goes first (milestones in order)`;
}

/** The epic levels above a ticket: its epic and, for a child epic, the top-level one (ADR-0131). */
const CHAIN_DEPTH = 2;
const EPIC_NOT_FOUND = "Milestone can't be read: its epic wasn't found";

function log(message: string, fields: object) {
  console.log(
    JSON.stringify({ severity: "WARNING", message, component: "milestone-holds", ...fields }),
  );
}

/** Why a ticket in milestone `id` waits, or null when the milestone is approved. */
export function milestoneHoldReason(
  id: string,
  milestone: Pick<Milestone, "name" | "status"> | null,
): string | null {
  if (milestone === null) return `Milestone ${id} can't be read`;
  if (milestone.status === "approved") return null;
  return `Milestone ${milestone.name} is ${milestone.status === "parked" ? "parked" : "not reviewed"}`;
}

/**
 * One dispatch pass's milestone reads: each milestone is read once (`get`, never the project's
 * list), and only for tickets that have one. A null store holds every ticket that has a milestone.
 */
export class MilestoneHolds {
  private readonly read = new Map<string, Promise<Milestone | null>>();

  private list: Promise<Milestone[] | null> | null = null;
  private readonly done = new Map<string, Promise<boolean | null>>();
  private reviews: Promise<Set<string> | null> | null = null;

  constructor(
    private readonly store: MilestoneReader | null,
    private readonly projectId: string,
    /** Milestones in order (AI-482): how to read a milestone's epics; null: the setting is off. */
    private readonly order: MilestoneEpicReader | null = null,
  ) {}

  /**
   * Why `ticket` waits, or null when it may start. `tickets` must hold its epic chain (its epic
   * and that epic's parent); a chain that ends at a ticket missing from it holds the ticket.
   */
  async reasonFor(ticket: Ticket, tickets: readonly Ticket[]): Promise<string | null> {
    const top = topLevelOf(ticket, tickets);
    if (top.parentId) return EPIC_NOT_FOUND;
    const id = milestoneOf(ticket, tickets);
    if (id === null) return null;
    const own = milestoneHoldReason(id, await this.milestone(id));
    if (own !== null || this.order === null) return own;
    return this.aheadReason(id, this.order);
  }

  /** In-order mode: why milestone `id` waits for an earlier approved one, or null. */
  private async aheadReason(id: string, order: MilestoneEpicReader): Promise<string | null> {
    const ordered = await this.ordered();
    const at = ordered?.findIndex((m) => m.id === id) ?? -1;
    // Fail closed: a list that can't be read, or misses the milestone, holds its tickets.
    if (!ordered || at < 0) return ORDER_UNREADABLE;
    for (const earlier of ordered.slice(0, at)) {
      if (earlier.status !== "approved") continue;
      const done = await this.isDone(earlier, order);
      if (done === null) return `Milestone ${earlier.name} can't be read`;
      if (!done) return milestoneAheadReason(earlier);
      const open = await this.openReviews();
      if (open === null) return `The review of milestone ${earlier.name} can't be read`;
      if (open.has(earlier.id)) return milestoneReviewReason(earlier);
    }
    return null;
  }

  /** The milestones whose review isn't marked done, read once per pass; null when unreadable. */
  private openReviews(): Promise<Set<string> | null> {
    this.reviews ??= this.store?.listOpenReviews
      ? this.store
          .listOpenReviews(this.projectId)
          .then((ids) => new Set(ids))
          .catch((err: unknown) => {
            log("milestone reviews not read: later milestones wait", {
              projectId: this.projectId,
              error: String(err),
            });
            return null;
          })
      : Promise.resolve(new Set<string>());
    return this.reviews;
  }

  private ordered(): Promise<Milestone[] | null> {
    this.list ??= this.store?.list
      ? this.store
          .list(this.projectId)
          .then((all) => [...all].sort(byMilestoneOrder))
          .catch((err: unknown) => {
            log("milestone list not read: tickets in milestones wait", {
              projectId: this.projectId,
              error: String(err),
            });
            return null;
          })
      : Promise.resolve(null);
    return this.list;
  }

  /** Whether `m` is done, read once per pass; null when its epics can't be read. */
  private isDone(m: Milestone, order: MilestoneEpicReader): Promise<boolean | null> {
    let pending = this.done.get(m.id);
    if (!pending) {
      pending = order(m.id)
        .then((tickets) => milestoneDone(m, milestoneEpics(tickets, m.id)))
        .catch((err: unknown) => {
          log("milestone epics not read: later milestones wait", {
            projectId: this.projectId,
            id: m.id,
            error: String(err),
          });
          return null;
        });
      this.done.set(m.id, pending);
    }
    return pending;
  }

  private milestone(id: string): Promise<Milestone | null> {
    let pending = this.read.get(id);
    if (!pending) {
      pending = this.store
        ? this.store.get(this.projectId, id).catch((err: unknown) => {
            log("milestone not read: its tickets wait", {
              projectId: this.projectId,
              id,
              error: String(err),
            });
            return null;
          })
        : Promise.resolve(null);
      this.read.set(id, pending);
    }
    return pending;
  }
}

/**
 * The tickets above `ticket` (its epic, and a child epic's parent) not already in `known`, read
 * one `getTicket` each: at most two reads, none for a ticket without a parent. A parent that
 * doesn't exist is left out, so `MilestoneHolds.reasonFor` holds the ticket.
 */
export async function epicChainOf(
  tracker: Pick<WorkTracker, "getTicket">,
  ticket: Ticket,
  known: readonly Ticket[] = [],
): Promise<Ticket[]> {
  const byId = new Map(known.map((t) => [t.id, t]));
  const chain: Ticket[] = [];
  let next = ticket.parentId;
  for (let depth = 0; next && depth < CHAIN_DEPTH; depth += 1) {
    const parent = byId.get(next) ?? (await tracker.getTicket(ticket.projectId, next));
    if (!parent) break;
    if (!byId.has(parent.id)) chain.push(parent);
    next = parent.parentId;
  }
  return chain;
}

/** Whether dispatch takes `ticket` from where it is: Ready, or Up next (refine). */
function dispatchesFrom(ticket: Pick<Ticket, "stage" | "upNextRank">): boolean {
  // Ideas (Backlog, not in Up next) never dispatch, so their line stays "Backlog · …".
  return ticket.stage === "ready" || (ticket.stage === "backlog" && ticket.upNextRank !== null);
}

/**
 * `ticketMilestoneHold` from data already loaded (AI-311: the web's status line): the project's
 * tickets and its milestone list. A milestone missing from the list holds the ticket, as a
 * failed read does in dispatch.
 */
export function listedMilestoneHold(
  ticket: Ticket,
  tickets: readonly Ticket[],
  milestones: readonly Pick<Milestone, "id" | "name" | "status" | "order">[],
  /** The project's `milestonesInOrder` (AI-482); `tickets` must then hold every epic. */
  inOrder = false,
  /** AI-483: ids of milestones whose review isn't marked done. */
  openReviews: readonly string[] = [],
): string | null {
  if (!dispatchesFrom(ticket)) return null;
  if (topLevelOf(ticket, tickets).parentId) return EPIC_NOT_FOUND;
  const id = milestoneOf(ticket, tickets);
  if (id === null) return null;
  const own = milestoneHoldReason(id, milestones.find((m) => m.id === id) ?? null);
  if (own !== null || !inOrder) return own;
  const ordered = [...milestones].sort(
    (a, b) => a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
  const at = ordered.findIndex((m) => m.id === id);
  for (const m of ordered.slice(0, at)) {
    if (m.status !== "approved") continue;
    if (!milestoneDone(m, milestoneEpics(tickets, m.id))) return milestoneAheadReason(m);
    if (openReviews.includes(m.id)) return milestoneReviewReason(m);
  }
  return null;
}

/**
 * Why `ticket` waits on its milestone, for its status line (AI-306): only in Ready and in Up
 * next (refine takes it), else null. Reads at most its two epics (none already in `known`) and
 * its milestone.
 */
export async function ticketMilestoneHold(
  tracker: Pick<WorkTracker, "getTicket">,
  milestones: MilestoneReader | null,
  ticket: Ticket,
  known: readonly Ticket[] = [],
  /** Milestones in order (AI-482, `milestoneOrderOf`); null: the setting is off. */
  order: MilestoneEpicReader | null = null,
): Promise<string | null> {
  if (!dispatchesFrom(ticket)) return null;
  const chain = [...known, ...(await epicChainOf(tracker, ticket, known))];
  return new MilestoneHolds(milestones, ticket.projectId, order).reasonFor(ticket, chain);
}
