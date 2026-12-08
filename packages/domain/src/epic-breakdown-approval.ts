import {
  WorkTrackerError,
  type EpicBreakdown,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import type { MilestoneService } from "./milestone-service";
import type { TicketService } from "./tickets";

/**
 * What approving an epic breakdown creates (`EpicBreakdownService.decide`), each step resumable:
 * the drafted tickets under the epic, then the split epics.
 *
 * Split epics (AI-638): a breakdown draft may propose further epics (`proposal.split`) when the
 * epic needs more than one proposal's tickets or holds more than one outcome. Approval
 * (`EpicBreakdownService.decide`) creates each one Andy kept as a top-level epic on the same
 * milestone, after the tickets, with no tickets of its own: auto-plan (or Andy) drafts its
 * breakdown next. One already on the milestone with the same title is recorded instead.
 */

/** The reason the milestone's change log shows for a split epic. */
export const SPLIT_EPIC_REASON = "Split from an approved epic breakdown";

/** The split indexes to create: the chosen ones that exist, once each, in order; omitted: all. */
export function keptSplit(proposed: number, chosen: readonly number[] | undefined): number[] {
  const all = Array.from({ length: proposed }, (_, i) => i);
  if (chosen === undefined) return all;
  return all.filter((i) => chosen.includes(i));
}

/**
 * The split indexes an approval creates: a new one the chosen ones, or all; a resumed one keeps
 * what it first kept unless the caller names a choice before any split epic exists (as `upNext`,
 * AI-639). Refused before anything is created when some are kept and the epic has no milestone.
 */
export function splitChoice(
  epic: Pick<Ticket, "key" | "milestoneId">,
  stored: EpicBreakdown,
  resuming: boolean,
  chosen: readonly number[] | undefined,
): number[] {
  const started = stored.splitEpicIds.length > 0;
  const first = resuming && (chosen === undefined || started) ? stored.splitKept : null;
  const kept = first ?? keptSplit(stored.proposal.split?.length ?? 0, chosen);
  if (kept.length > 0 && !epic.milestoneId) {
    throw new DomainError(
      "not_acceptable",
      started
        ? `${epic.key} is not in a milestone any more and some of its split epics exist: put it back on one to finish the approval`
        : `${epic.key} is not in a milestone, so its split epics have nowhere to go: put it on one, or approve without them`,
    );
  }
  return kept;
}

/** What a decision did: the breakdown, the tickets and the split epics approval created. */
export interface EpicBreakdownDecided {
  breakdown: EpicBreakdown;
  tickets: Ticket[];
  /** The split epics created (or found on the milestone), in kept order. */
  epics: Ticket[];
}

const sameTitle = (a: string, b: string) =>
  a.trim().toLowerCase().replace(/\s+/g, " ") === b.trim().toLowerCase().replace(/\s+/g, " ");

export interface ApprovalDeps {
  tracker: Pick<WorkTracker, "getTicket" | "listTickets" | "listEvents">;
  tickets: Pick<TicketService, "create">;
  milestones: Pick<MilestoneService, "setEpicMilestone">;
}

/**
 * Creates the drafted tickets not yet recorded on `start`, calling `record` with the ids so far
 * after each (the caller stores them and renews its lease). When resuming, a ticket an earlier
 * attempt of this approval created but didn't record is found and recorded instead: a child of
 * the epic created by the approver since the approval started, with the same title and body. A
 * ticket the epic had before is never adopted.
 */
export async function createDraftedTickets(
  deps: ApprovalDeps,
  epic: Ticket,
  start: EpicBreakdown,
  resuming: boolean,
  record: (ticketIds: string[]) => Promise<void>,
): Promise<Ticket[]> {
  const made: Ticket[] = [];
  for (const id of start.ticketIds) {
    const t = await deps.tracker.getTicket(epic.projectId, id);
    if (!t) throw new WorkTrackerError("not_found", `ticket ${id} not found`);
    made.push(t);
  }
  const drafted = start.proposal.tickets;
  const orphans: Ticket[] = [];
  if (resuming && made.length < drafted.length && start.decidedAt && start.decidedBy) {
    const since = start.decidedAt;
    const candidates = (await deps.tracker.listTickets(epic.projectId)).filter(
      (t) => t.parentId === epic.id && t.createdAt >= since && !start.ticketIds.includes(t.id),
    );
    for (const t of candidates) {
      const [created] = await deps.tracker.listEvents(epic.projectId, t.id);
      if (created?.kind === "created" && created.actor === start.decidedBy) orphans.push(t);
    }
  }
  for (const [i, d] of drafted.entries()) {
    if (i < made.length) continue;
    const at = orphans.findIndex((t) => t.title === d.title && t.body === d.body);
    const ticket =
      (at >= 0 ? orphans.splice(at, 1)[0] : undefined) ??
      (await deps.tickets.create(
        epic.projectId,
        {
          type: d.type,
          title: d.title,
          body: d.body,
          parentId: epic.id,
          acceptanceCriteria: d.acceptanceCriteria,
          size: d.size,
          sizeReason: d.sizeReason,
          touches: d.touches,
        },
        start.decidedBy ?? "system",
      ));
    made.push(ticket);
    await record(made.map((t) => t.id));
  }
  return made;
}

/**
 * Creates the kept split epics not yet recorded on `start`, each on `epic`'s milestone, calling
 * `record` with the ids so far after each (the caller stores them and renews its lease). A
 * top-level epic already on that milestone with the same title, or one this approval created but
 * didn't place or record before a failure, is recorded instead, so approving again never makes a
 * second. Returns the split epics in kept order.
 */
export async function createSplitEpics(
  deps: ApprovalDeps,
  epic: Ticket,
  start: EpicBreakdown,
  record: (splitEpicIds: string[]) => Promise<void>,
): Promise<Ticket[]> {
  const kept = (start.splitKept ?? []).flatMap((i) => {
    const s = start.proposal.split?.[i];
    return s ? [s] : [];
  });
  if (kept.length === 0) return [];
  const milestoneId = epic.milestoneId;
  if (!milestoneId) throw new DomainError("not_acceptable", `${epic.key} is not in a milestone`);
  const actor = start.decidedBy ?? "system";
  const made: Ticket[] = [];
  for (const id of start.splitEpicIds) {
    const t = await deps.tracker.getTicket(epic.projectId, id);
    if (!t) throw new WorkTrackerError("not_found", `ticket ${id} not found`);
    made.push(t);
  }
  if (made.length >= kept.length) return made;
  const since = start.decidedAt ?? "";
  const known = (await deps.tracker.listTickets(epic.projectId)).filter(
    (t) =>
      t.type === "epic" &&
      !t.parentId &&
      !t.archived &&
      t.stage !== "cancelled" &&
      t.id !== epic.id &&
      !start.splitEpicIds.includes(t.id) &&
      (t.milestoneId === milestoneId || (t.milestoneId === null && t.createdAt >= since)),
  );
  for (const [i, split] of kept.entries()) {
    if (i < made.length) continue;
    const at = known.findIndex((t) => sameTitle(t.title, split.title));
    const ticket =
      (at >= 0 ? known.splice(at, 1)[0] : undefined) ??
      (await deps.tickets.create(
        epic.projectId,
        {
          type: "epic",
          title: split.title,
          body: `Split from ${epic.key}: ${epic.title}, when its breakdown was approved.`,
          outcome: split.outcome,
        },
        actor,
      ));
    made.push(
      await deps.milestones.setEpicMilestone(
        epic.projectId,
        ticket.id,
        milestoneId,
        actor,
        SPLIT_EPIC_REASON,
      ),
    );
    await record(made.map((t) => t.id));
  }
  return made;
}
