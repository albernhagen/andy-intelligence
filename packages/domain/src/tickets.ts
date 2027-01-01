import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_ROUTING,
  NewTicket,
  type Stage,
  compareRanks,
  WorkTrackerError,
  notFound,
  type EventActor,
  type MergeMode,
  type Project,
  type Question,
  type Ticket,
  type TicketEvent,
  type TicketFields,
  type TicketRouting,
  type Worker,
  type WorkerChoice,
  type WorkerView,
} from "@andy/contracts";
import { checkDor, type DorResult } from "./dor";
import { DomainError } from "./errors";
import { onlyToMerge } from "./needs-you-reason";
import { readySkip, readySkipText } from "./next-up";
import { isOwner, requireCan } from "./permissions";
import { isSessionRouteFlag } from "./protected-route";
import { toMergeCandidates } from "./waiting-merges";
import { inboxCards, waitingCounts, type NeedsYou } from "./inbox-order";
import { waitingBehind } from "./needs-you-decisions-behind";
import {
  blockerKeys,
  blockerProblem,
  needsCheckProblem,
  outcomeProblem,
  parentProblem,
  projectOfKey,
  reorderRank,
  type ReorderAnchor,
} from "./ticket-edits";
import { blockerChain, parentChain } from "./ticket-reads";
import { rankBetween } from "./ranks";
import { isDispatchable, resolveWorker, workerView } from "./worker";
import { epicOf, withEpicOverrides } from "./overrides";
import { requireOverrideNotLooser } from "./merge-mode";
import { routeLayers } from "./route-layers";
import { isUrgent } from "./urgent";
import { TicketQuestions } from "./ticket-questions";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "tickets", ...fields }));
}

export { DomainError } from "./errors";

/** Fields callers may edit; `dorStatus` is always computed here. */
/** ADR-0131: a milestone is attached only through `MilestoneService` (owner, logged). */
/** ADR-0239: `verification` is written only by a verify verdict's move (`MoveOptions`). */
export type EditableFields = Omit<
  TicketFields,
  "dorStatus" | "milestoneId" | "verification" | "e2e"
>;

/** The fields whose change can make a Ready ticket startable (AI-1572). */
const BUILD_QUEUE_FIELDS = ["touches", "blockedBy", "size", "overrides"] as const;

/** The edits only the owner may make, each checked only when it changes the ticket. */
function requireOwnerEdits(current: Ticket, fields: EditableFields, actor: EventActor): void {
  // ADR-0164: turning the check off closes a waiting epic, so only the owner changes it.
  if (fields.needsCheck !== undefined && fields.needsCheck !== current.needsCheck) {
    requireCan(actor, "epic_check", current.projectId);
  }
  // AI-1151 (ADR-0517): Urgent moves a ticket ahead of every other for a free slot.
  if (fields.urgent !== undefined && fields.urgent !== isUrgent(current)) {
    requireCan(actor, "mark_urgent", current.projectId);
  }
}

/** Most tickets one Up next batch moves (AI-999): a cap on the reads and writes it fans out to. */
export const MAX_UP_NEXT_BATCH = 50;

/** Why a ticket in an Up next batch didn't move. */
export type UpNextSkipReason = "not_found" | "not_in_backlog" | "already_up_next" | "changed";

export interface UpNextSkip {
  ticketId: string;
  key: string | null;
  reason: UpNextSkipReason;
}

export interface UpNextBatchResult {
  /** Entered Up next, in the order given. */
  moved: Ticket[];
  skipped: UpNextSkip[];
}

/** One ticket at a glance: where it is, what blocks Ready, and what happened lately. */
export interface TicketStatus {
  ticket: Ticket;
  readiness: DorResult;
  questions: Question[];
  recentEvents: TicketEvent[];
  worker: Worker;
  /**
   * Its build worker, tier and route, and the layer that set each (AI-282: M9). null when the
   * routing configs can't be read: the rest of the status still answers, and the error is logged.
   */
  routing: TicketRouting | null;
}

/** Every project with its unarchived ticket count per stage, plus the size of the Needs-you inbox. */
export interface Overview {
  projects: {
    key: string;
    name: string;
    ticketsByStage: Record<Stage, number>;
    dispatch: Pick<Project, "runsAtOnce" | "paused" | "lastDispatch">;
  }[];
  /** Tickets waiting on Andy, as the header counts them (AI-347); `stale` is the Done part. */
  needsYou: { tickets: number; stale: number };
}

/** How many history events `status` returns, newest last. */
export const RECENT_EVENTS = 5;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ticket rules on top of a WorkTracker: stage machine, Ready checklist, Needs-you flag.
 * Derived fields (dorStatus, needsAttention) are written as a follow-up update by "system"; that
 * second write isn't atomic with the first, which is acceptable for a single user and is
 * corrected by the next change to the ticket.
 */
export class TicketService extends TicketQuestions {
  /** A new ticket lands in Ideas and costs nothing, unless `upNext` pulls it forward (ADR-0075). */
  async create(
    projectId: string,
    input: NewTicket,
    actor: EventActor,
    { upNext = false, urgent = false }: { upNext?: boolean; urgent?: boolean } = {},
  ): Promise<Ticket> {
    const parsed = NewTicket.parse(input);
    const badOutcome = outcomeProblem(parsed) ?? needsCheckProblem(parsed);
    if (badOutcome) throw new DomainError("invalid_field", badOutcome);
    // AI-1150: checked before the ticket exists, so a refused mark leaves nothing half made.
    if (urgent) requireCan(actor, "mark_urgent", projectId);
    await this.checkMergeModeOverride(projectId, parsed.overrides?.mergeMode);
    const parentId = parsed.parentId && (await this.parentIdOf(projectId, parsed.parentId));
    const sourceTicketId =
      parsed.sourceTicketId && (await this.sourceIdOf(projectId, parsed.sourceTicketId, null));
    const dorStatus = checkDor(parsed, 0).met ? "met" : "not_met";
    const created = await this.tracker.createTicket(
      projectId,
      { ...parsed, parentId, sourceTicketId, dorStatus },
      actor,
    );
    // AI-1150: an ordinary edit, so the history records who marked it, as on the ticket page.
    const ticket = urgent
      ? await this.update(projectId, created.id, { urgent: true }, actor)
      : created;
    return upNext ? this.setUpNext(projectId, ticket.id, { upNext: true }, actor) : ticket;
  }

  /**
   * A new ticket's parent, given as a key or an id (AI-130): the epic's id, or a refusal, as
   * `reparentByKey` and `update` refuse. A new ticket has no children, so no cycle check.
   */
  private async parentIdOf(projectId: string, parent: string): Promise<string> {
    const found =
      (projectOfKey(parent) === null ? await this.tracker.getTicket(projectId, parent) : null) ??
      (await this.tracker.getTicketByKey(projectId, parent));
    if (!found) throw new DomainError("invalid_reference", `${parent} is not in this project`);
    if (found.type !== "epic") {
      throw new DomainError("invalid_reference", `${found.key} is not an epic`);
    }
    return found.id;
  }

  /**
   * AI-1198: a ticket's source, given as a key or an id: the id of a ticket in the same project
   * other than `self`, or a refusal before anything is written.
   */
  private async sourceIdOf(projectId: string, source: string, self: string | null) {
    const found =
      // Ticket ids are UUIDs: anything else is never read as a storage path.
      (UUID.test(source) ? await this.tracker.getTicket(projectId, source) : null) ??
      (projectOfKey(source) !== null ? await this.tracker.getTicketByKey(projectId, source) : null);
    if (!found) throw new DomainError("invalid_reference", `${source} is not in this project`);
    if (found.id === self) {
      throw new DomainError("invalid_reference", `${found.key} can't be its own source`);
    }
    return found.id;
  }

  /**
   * Moves a Backlog ticket between Ideas and Up next, or reorders it in Up next (ADR-0075).
   * Entering is the refine trigger. Leaving withdraws its open questions: refine asks afresh on
   * the next entry, and a promoted assumption goes back to being an assumption.
   */
  async setUpNext(
    projectId: string,
    ticketId: string,
    { upNext, rank = null }: { upNext: boolean; rank?: string | null },
    actor: EventActor,
  ): Promise<Ticket> {
    const ticket = await this.require(projectId, ticketId);
    if (ticket.stage !== "backlog") {
      throw new DomainError("invalid_transition", `${ticket.key} is not in Backlog`);
    }
    const inUpNext = ticket.upNextRank !== null;
    if (!upNext) {
      if (!inUpNext) return ticket;
      await this.withdrawOpenQuestions(ticketId, actor);
      return this.tracker.updateTicket(
        projectId,
        ticketId,
        {
          fields: {
            upNextRank: null,
            upNextAt: null,
            needsAttention: false,
            refineAssumptions: ticket.refineAssumptions.map((a) =>
              a.status === "promoted" ? { ...a, status: "assumed", questionId: null } : a,
            ),
          },
          ifUpdatedAt: ticket.updatedAt,
        },
        actor,
      );
    }
    if (inUpNext) {
      if (!rank) return ticket;
      return this.tracker.updateTicket(
        projectId,
        ticketId,
        { fields: { upNextRank: rank }, ifUpdatedAt: ticket.updatedAt },
        actor,
      );
    }
    const entered = await this.enterUpNext(
      ticket,
      rank ?? (await this.endOfUpNext(projectId)),
      actor,
    );
    await this.dispatchNext?.(projectId);
    return entered;
  }

  /**
   * Moves several Ideas to Up next in one go (AI-999), in the order given, after the ones
   * already there. Each one is checked and written as `setUpNext` would; one that can't move is
   * skipped with its reason and the rest still move. The build queue wakes once, at the end.
   */
  async setUpNextMany(
    projectId: string,
    ticketIds: readonly string[],
    actor: EventActor,
  ): Promise<UpNextBatchResult> {
    requireCan(actor, "set_up_next", projectId);
    const ids = [...new Set(ticketIds)];
    if (ids.length === 0) throw new DomainError("invalid_transition", "Pick at least one ticket");
    if (ids.length > MAX_UP_NEXT_BATCH) {
      throw new DomainError(
        "invalid_transition",
        `At most ${MAX_UP_NEXT_BATCH} tickets at once; ${ids.length} were picked`,
      );
    }
    const backlog = await this.tracker.listTickets(projectId, { stage: "backlog" });
    const byId = new Map(backlog.map((t) => [t.id, t]));
    let last =
      backlog
        .flatMap((t) => t.upNextRank ?? [])
        .sort(compareRanks)
        .at(-1) ?? null;
    const moved: Ticket[] = [];
    const skipped: UpNextSkip[] = [];
    for (const id of ids) {
      const ticket = byId.get(id) ?? (await this.tracker.getTicket(projectId, id));
      if (!ticket) {
        skipped.push({ ticketId: id, key: null, reason: "not_found" });
        continue;
      }
      if (ticket.stage !== "backlog") {
        skipped.push({ ticketId: id, key: ticket.key, reason: "not_in_backlog" });
        continue;
      }
      if (ticket.upNextRank !== null) {
        skipped.push({ ticketId: id, key: ticket.key, reason: "already_up_next" });
        continue;
      }
      const rank = rankBetween(last, null);
      try {
        moved.push(await this.enterUpNext(ticket, rank, actor));
        last = rank;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
        // Changed since the read (ifUpdatedAt): skip it, the others still move.
        skipped.push({ ticketId: id, key: ticket.key, reason: "changed" });
      }
    }
    if (moved.length > 0) await this.dispatchNext?.(projectId);
    log("INFO", "up next batch", { projectId, moved: moved.length, skipped: skipped.length });
    return { moved, skipped };
  }

  /**
   * AI-639: an approved plan's stories go on to build without another click. Each one still in
   * Ideas, in draft order: Definition of Ready met: Ready (auto-build takes it); otherwise: Up
   * next (auto-refine readies it). Epics never move (their state follows their stories), and a
   * story moved since it was created is left where it is. Used by epic breakdown and plan change
   * approval.
   *
   * AI-895: one batch. The Up next lane is read once per project for the ranks, and the build
   * queue wakes once per project at the end, not after each ticket (each wake reads every
   * project and the project's lanes).
   */
  async sendOn(made: readonly Ticket[], actor: EventActor): Promise<void> {
    const lastRank = new Map<string, string>();
    // Projects to wake once at the end. A made ticket already in Ready or Up next counts too: a
    // retry after a failed batch must still wake for the tickets the first run moved.
    const wake = new Set<string>();
    try {
      for (const t of made) {
        if (t.type === "epic") continue;
        const now = await this.tracker.getTicket(t.projectId, t.id);
        if (!now || now.archived) continue;
        if (now.stage === "ready" || (now.stage === "backlog" && now.upNextRank !== null)) {
          wake.add(now.projectId);
          continue;
        }
        if (now.stage !== "backlog") continue;
        if (checkDor(now, await this.openQuestionCount(now.id)).met) {
          await this.writeMove(now, "ready", actor, false, null, false, undefined, false);
        } else {
          const rank = rankBetween(
            lastRank.get(now.projectId) ?? (await this.endOfUpNextRank(now.projectId)),
            null,
          );
          await this.enterUpNext(now, rank, actor);
          lastRank.set(now.projectId, rank);
        }
        wake.add(now.projectId);
      }
    } finally {
      // Wake even when a later move throws, so the tickets already moved aren't left waiting.
      for (const projectId of wake) await this.dispatchNext?.(projectId);
    }
  }

  async update(
    projectId: string,
    ticketId: string,
    fields: EditableFields,
    actor: EventActor,
    ifUpdatedAt?: string,
  ): Promise<Ticket> {
    const current = await this.require(projectId, ticketId);
    requireOwnerEdits(current, fields, actor);
    await this.checkMergeModeOverride(projectId, fields.overrides?.mergeMode);
    if (fields.parentId && fields.parentId !== current.parentId) {
      const chain = await parentChain(this.tracker, projectId, fields.parentId);
      const problem = parentProblem(current, fields.parentId, chain);
      if (problem) throw new DomainError("invalid_reference", problem);
    }
    if (fields.blockedBy) {
      fields = { ...fields, blockedBy: await this.checkedBlockers(current, fields.blockedBy) };
    }
    if (fields.sourceTicketId) {
      const sourceTicketId = await this.sourceIdOf(projectId, fields.sourceTicketId, current.id);
      fields = { ...fields, sourceTicketId };
    }
    const merged = { ...current, ...stripUndefined(fields) };
    const badOutcome = outcomeProblem(merged) ?? needsCheckProblem(merged);
    if (badOutcome) throw new DomainError("invalid_field", badOutcome);
    const dor = checkDor(merged, await this.openQuestionCount(ticketId));
    const updated = await this.tracker.updateTicket(
      projectId,
      ticketId,
      { fields: { ...fields, dorStatus: dor.met ? "met" : "not_met" }, ifUpdatedAt },
      actor,
    );
    // AI-116: an epic's overrides cascade, so an edit may free its Ready children to build.
    const epicOverrides = current.type === "epic" && fields.overrides !== undefined;
    // AI-1572: a Ready ticket's edit may make it startable, and nothing else would wake the queue.
    const mayStart =
      updated.stage === "ready" &&
      BUILD_QUEUE_FIELDS.some((f) => !isDeepStrictEqual(current[f], merged[f]));
    if (epicOverrides || mayStart) {
      // The edit is saved, so a failed wake is logged, never thrown to the caller.
      await this.dispatchNext?.(projectId).catch((err: unknown) =>
        log("ERROR", "dispatch after an edit failed", {
          ticket: updated.key,
          error: String(err),
        }),
      );
    }
    return updated;
  }

  /**
   * The blockers to store, as keys of tickets in any project (AI-96). A new entry must name a
   * ticket (`not_found` otherwise) and mustn't close a cycle; an entry already on the ticket stays
   * even if its ticket is gone, so it can still be removed.
   */
  private async checkedBlockers(ticket: Ticket, blockedBy: readonly string[]): Promise<string[]> {
    const added = blockedBy.filter((ref) => !ticket.blockedBy.includes(ref));
    // The existing entries are read too (not checked), so old id entries come back as keys.
    const byRef = await blockerChain(this.tracker, ticket, blockedBy);
    const missing = added.find((ref) => !byRef.has(ref));
    if (missing) throw notFound("ticket", missing);
    const problem = blockerProblem(ticket, blockedBy, byRef);
    if (problem) throw new DomainError("invalid_reference", problem);
    return blockerKeys(blockedBy, byRef);
  }

  /** Who does the ticket's work (ADR-0082). */
  async worker(projectId: string, ticketId: string): Promise<WorkerView> {
    const [ticket, project] = await Promise.all([
      this.require(projectId, ticketId),
      this.requireProject(projectId),
    ]);
    return workerView(ticket, project, await this.epicFor(ticket));
  }

  /** ADR-0124: a ticket or epic may set a stricter merge mode than its project, never looser. */
  private async checkMergeModeOverride(projectId: string, mode: MergeMode | undefined) {
    if (mode) requireOverrideNotLooser(mode, await this.requireProject(projectId));
  }

  /** Its build worker, tier and route, and which layer set each (AI-282: M9). Read-only. */
  async routing(projectId: string, ticketId: string): Promise<TicketRouting> {
    const [ticket, project] = await Promise.all([
      this.require(projectId, ticketId),
      this.requireProject(projectId),
    ]);
    return this.routingFor(ticket, project);
  }

  private async routingFor(ticket: Ticket, project: Project): Promise<TicketRouting> {
    const [epic, global, projectConfig] = await Promise.all([
      this.epicFor(ticket),
      this.routingStore ? this.routingStore.getGlobal() : DEFAULT_ROUTING,
      this.routingStore ? this.routingStore.getProject(project.id) : null,
    ]);
    return routeLayers({ ticket, epic, project, global, projectConfig });
  }

  /** The resolved worker of each ticket, by id; reads each project once. */
  async workersFor(tickets: Ticket[]): Promise<Map<string, Worker>> {
    const ids = [...new Set(tickets.map((t) => t.projectId))];
    const projects = new Map(
      await Promise.all(ids.map(async (id) => [id, await this.requireProject(id)] as const)),
    );
    // AI-116: a child takes its epic's pick, so read parents the list doesn't hold (once each).
    const listed = new Set(tickets.map((t) => t.id));
    const missing = [
      ...new Map(
        tickets
          .filter((t) => t.parentId && !listed.has(t.parentId))
          .map((t) => [t.parentId!, t.projectId] as const),
      ),
    ];
    const parents = await Promise.all(missing.map(([id, p]) => this.tracker.getTicket(p, id)));
    const pool = [...tickets, ...parents.filter((p): p is Ticket => p !== null)];
    return new Map(
      tickets.map((t) => [
        t.id,
        resolveWorker(withEpicOverrides(t, epicOf(t, pool)), projects.get(t.projectId)!),
      ]),
    );
  }

  /**
   * Stores the ticket's own pick, or clears it (null). A switch to an agent may free the ticket
   * for the dispatcher. A run already in flight is left alone (out of scope, ADR-0082).
   */
  async setWorker(
    projectId: string,
    ticketId: string,
    worker: WorkerChoice | null,
    actor: EventActor,
  ): Promise<WorkerView> {
    requireCan(actor, "set_worker", projectId);
    const [ticket, project] = await Promise.all([
      this.require(projectId, ticketId),
      this.requireProject(projectId),
    ]);
    // AI-1267: a session holds one ticket it builds; an epic never builds, and its pick would
    // hold every child.
    if (worker === "session" && ticket.type === "epic") {
      throw new DomainError(
        "invalid_field",
        `${ticket.key} is an epic: a session holds a ticket it builds`,
      );
    }
    const overrides = { ...ticket.overrides };
    // A harness pin (e.g. `claude-code`) already is an agent: picking "agent" must not erase which one.
    const pinned = worker === "agent" && workerView(ticket, project).override === "agent";
    if (!pinned) {
      delete overrides.assignee;
      if (worker) overrides.assignee = worker;
    }
    // AI-1192: Andy's pick of the agent answers the session route's note: clear its flag.
    const frees = worker === "agent" && isOwner(actor) && isSessionRouteFlag(ticket);
    const updated = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: { overrides, ...(frees ? { needsAttention: false, needsYouReason: null } : {}) },
        ifUpdatedAt: ticket.updatedAt,
      },
      actor,
    );
    const epic = await this.epicFor(updated);
    if (isDispatchable(updated, project, epic)) await this.dispatchNext?.(projectId);
    const view = workerView(updated, project, epic);
    if (!frees) return view;
    // Something else may still stop the build: say what, in the answer and on the ticket.
    const skip = readySkip(updated, epic ? [epic] : [], project);
    if (!skip) return view;
    const blocked = readySkipText(skip, updated, project);
    await this.tracker.addComment(projectId, ticketId, `Build still waits: ${blocked}`, "system");
    return { ...view, blocked };
  }

  /** Re-parents by key: `parent` is an epic's key in the same project, or null for none. */
  async reparentByKey(key: string, parent: string | null, actor: EventActor): Promise<Ticket> {
    const ticket = await this.findByKey(key);
    let parentId: string | null = null;
    if (parent !== null) {
      const found = await this.tracker.getTicketByKey(ticket.projectId, parent);
      if (!found) throw new DomainError("invalid_reference", `${parent} is not in this project`);
      parentId = found.id;
    }
    return this.update(ticket.projectId, ticket.id, { parentId }, actor, ticket.updatedAt);
  }

  /** Places a ticket next to another in its lane; order is priority (ADR-0058). */
  async reorderByKey(key: string, anchor: ReorderAnchor, actor: EventActor): Promise<Ticket> {
    const ticket = await this.findByKey(key);
    // Only the ticket's own lane (AI-222); a lane never holds archived tickets outside Done. A
    // top-level epic's lane is its milestone's epics, in any stage (AI-405), so it reads them all.
    const topLevelEpic = ticket.type === "epic" && ticket.parentId === null;
    const lane = await this.tracker.listTickets(
      ticket.projectId,
      topLevelEpic ? undefined : { stage: ticket.stage },
    );
    const placed = reorderRank(ticket, anchor, lane);
    if (typeof placed === "string") throw new DomainError("invalid_reference", placed);
    return placed.lane === "up_next"
      ? this.setUpNext(ticket.projectId, ticket.id, { upNext: true, rank: placed.rank }, actor)
      : this.update(ticket.projectId, ticket.id, { rank: placed.rank }, actor, ticket.updatedAt);
  }

  /**
   * The Needs-you inbox: open questions, their tickets and flagged tickets, across all projects. Archived and
   * cancelled tickets are left out, so a question that slips past a cancel never shows.
   * `waitingBehind` (AI-1051): per flagged ticket, the open tickets its `blockedBy` holds up, so
   * the inbox ranks its decisions by what they unblock.
   */
  async needsYou(): Promise<{
    questions: Question[];
    tickets: Ticket[];
    /** `WaitingBehind`, spelled out so callers' inferred types can name it. */
    waitingBehind: Record<string, { ticketId: string; projectId: string }[]>;
  }> {
    const projects = await this.tracker.listProjects();
    // Each project's tickets come from its snapshot (AI-319): flags, archives and cancels are
    // filtered in memory, so a call reads the changed tickets, not every archived one.
    const [questions, all] = await Promise.all([
      this.tracker.listQuestions({ status: "open" }),
      Promise.all(projects.map((p) => this.projectTickets.list(p.id))),
    ]);
    const tickets = all.flat();
    const hidden = new Set(
      tickets.filter((t) => t.archived || t.stage === "cancelled").map((t) => t.id),
    );
    const visible = questions.filter((q) => !hidden.has(q.ticketId));
    // A flag left on a finished ticket (AI-2) isn't waiting on anyone, unless a question is open
    // (the inbox lists those under Stale). A ticket with an open question comes back even without
    // its flag, so every card has its ticket and a Done one counts as stale (AI-347). AI-872: a
    // flag that only asks for Andy's merge is his To merge list's row, not a Needs-you one.
    // Only when that list really shows its PR (`listedToMerge`); a merge_hold is rare, so its
    // run read is too.
    // Only tickets the To merge list reads (its cap and archive filter), so none drops from both.
    const asked = new Set(visible.map((q) => q.ticketId));
    const holds = toMergeCandidates(tickets).checked.filter(
      (t) => !hidden.has(t.id) && !asked.has(t.id) && onlyToMerge(t),
    );
    const listed = new Set(
      (
        await Promise.all(holds.map(async (t) => ((await this.listedToMerge(t)) ? t.id : null)))
      ).filter((id): id is string => id !== null),
    );
    const flagged = tickets.filter(
      (t) =>
        !hidden.has(t.id) &&
        (asked.has(t.id) || (t.needsAttention && t.stage !== "done" && !listed.has(t.id))),
    );
    // Every reader gets the inbox's order (AI-40).
    const { active, stale } = inboxCards({ questions: visible, tickets: flagged }, undefined, {
      fold: false,
    });
    return {
      // AI-1055: a merged question's siblings follow it, so every reader can merge them again.
      questions: [...active, ...stale].flatMap((c) =>
        c.questions.flatMap((q) => [q, ...(c.alsoAsked?.[q.id] ?? []).map((s) => s.question)]),
      ),
      tickets: flagged,
      waitingBehind: waitingBehind(
        tickets.filter((t) => !hidden.has(t.id)),
        flagged,
      ),
    };
  }

  async status(key: string): Promise<TicketStatus> {
    const ticket = await this.findByKey(key);
    const [questions, events] = await Promise.all([
      this.tracker.listQuestions({ ticketId: ticket.id }),
      this.tracker.listEvents(ticket.projectId, ticket.id),
    ]);
    const open = questions.filter((q) => q.status === "open").length;
    const project = await this.requireProject(ticket.projectId);
    return {
      ticket,
      readiness: checkDor(ticket, open),
      questions,
      recentEvents: events.slice(-RECENT_EVENTS),
      worker: resolveWorker(ticket, project, await this.epicFor(ticket)),
      routing: await this.routingFor(ticket, project).catch((err: unknown) => {
        log("ERROR", "ticket routing unreadable", { ticket: ticket.key, error: String(err) });
        return null;
      }),
    };
  }

  /** `inbox`: the Needs-you inbox when the caller already read it (MCP `status`, AI-539). */
  async overview(read?: NeedsYou): Promise<Overview> {
    const [projects, inbox] = await Promise.all([
      this.tracker.listProjects(),
      read ?? this.needsYou(),
    ]);
    const counted = await Promise.all(
      projects.map(async (p) => {
        const ticketsByStage = await this.tracker.countByStage(p.id);
        const { runsAtOnce, paused, lastDispatch } = p;
        return {
          key: p.key,
          name: p.name,
          ticketsByStage,
          dispatch: { runsAtOnce, paused, lastDispatch },
        };
      }),
    );
    const needs = waitingCounts(inbox);
    return {
      projects: counted,
      needsYou: { tickets: needs.total, stale: needs.stale },
    };
  }
}

function stripUndefined<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}
