import {
  WorkTrackerError,
  type EpicBreakdown,
  type EpicBreakdownProposal,
  type EventActor,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import type { MilestoneService } from "./milestone-service";
import { AUTOPILOT_ACTOR } from "./permissions";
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
  /** AI-894: the approval was queued; its tickets are created in the background. */
  queued?: true;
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
    // AI-895: only the epic's children, not the whole project.
    const children = await deps.tracker.listTickets(epic.projectId, { parentId: epic.id });
    const candidates = children.filter(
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

/** A drafted question as asked on the epic: required ones are urgent (AI-481). */
export const toQuestion = (q: EpicBreakdownProposal["questions"][number]) => ({
  text: q.question,
  options: q.options.map((o) => o.label),
  suggestedAnswer: q.recommendation.answer,
  urgency: q.required ? ("high" as const) : ("low" as const),
  context: q.context,
  choices: q.options,
  recommendation: q.recommendation,
});

/** Stages a created ticket may be in for Undo to take it back: nothing has built it. */
export const UNSTARTED: readonly Ticket["stage"][] = ["backlog", "ready", "cancelled"];

export interface UndoApprovalDeps {
  tracker: Pick<WorkTracker, "getTicket" | "getQuestion" | "askQuestions">;
  tickets: Pick<TicketService, "cancel" | "archive">;
}

/**
 * Undo of an approval Autopilot made (AI-720): cancels and archives the tickets it created, then
 * returns the breakdown as it waited before (`proposed`), its questions the approval withdrew
 * asked again in their place. Refused, with nothing changed, when Autopilot didn't approve it, an
 * approval is running, it created split epics, or any created ticket started building (In
 * progress or later): Andy cancels those himself. The caller writes the result.
 */
export async function undoApproval(
  deps: UndoApprovalDeps,
  epic: Ticket,
  stored: EpicBreakdown | null,
  actor: EventActor,
  now: Date,
): Promise<EpicBreakdown> {
  const ours =
    stored &&
    (stored.status === "approved" || stored.status === "approving") &&
    stored.decidedBy === AUTOPILOT_ACTOR;
  if (!stored || !ours) {
    throw new DomainError("not_acceptable", `${epic.key}'s breakdown isn't one Autopilot approved`);
  }
  if (stored.approvalLeaseUntil && Date.parse(stored.approvalLeaseUntil) > now.getTime()) {
    throw new DomainError(
      "not_acceptable",
      `an approval of ${epic.key}'s breakdown is running: try again in a few minutes`,
    );
  }
  if (stored.splitEpicIds.length > 0) {
    throw new DomainError("not_acceptable", `${epic.key}'s approval created split epics`);
  }
  const made: Ticket[] = [];
  for (const id of stored.ticketIds) {
    const t = await deps.tracker.getTicket(epic.projectId, id);
    if (t) made.push(t);
  }
  const started = made.filter((t) => !UNSTARTED.includes(t.stage));
  if (started.length > 0) {
    throw new DomainError(
      "not_acceptable",
      `${started.map((t) => t.key).join(", ")} started building since the approval: cancel ${started.length === 1 ? "it" : "them"} yourself, or leave the approval`,
    );
  }
  const reason = `Undo of Autopilot's approval of ${epic.key}'s breakdown`;
  for (const t of made) {
    if (t.stage !== "cancelled") await deps.tickets.cancel(epic.projectId, t.id, actor, reason);
    if (!t.archived) await deps.tickets.archive(epic.projectId, t.id, true, actor);
  }
  return {
    ...stored,
    status: "proposed",
    decidedBy: null,
    decidedAt: null,
    ticketIds: [],
    approvalLeaseUntil: null,
    approvalQueuedAt: null,
    splitKept: null,
    splitEpicIds: [],
    questionIds: await reaskWithdrawn(deps, epic, stored, actor),
  };
}

/** The draft's question ids with each one the approval withdrew asked again (same order). */
async function reaskWithdrawn(
  deps: UndoApprovalDeps,
  epic: Ticket,
  stored: EpicBreakdown,
  actor: EventActor,
): Promise<string[]> {
  const ids = [...stored.questionIds];
  const again: { at: number; drafted: EpicBreakdownProposal["questions"][number] }[] = [];
  for (const [at, id] of ids.entries()) {
    const q = await deps.tracker.getQuestion(id);
    const drafted = stored.proposal.questions[at];
    if (q?.status === "withdrawn" && drafted) again.push({ at, drafted });
  }
  if (again.length === 0) return ids;
  const asked = await deps.tracker.askQuestions(
    epic.projectId,
    epic.id,
    again.map((a) => toQuestion(a.drafted)),
    actor,
  );
  for (const [n, a] of again.entries()) {
    const q = asked[n];
    if (q) ids[a.at] = q.id;
  }
  return ids;
}
