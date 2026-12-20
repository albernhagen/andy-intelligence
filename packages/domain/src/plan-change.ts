import {
  PLAN_CHANGE_LIMITS,
  PlanChangeAnswers,
  PlanChangeProposal,
  WorkTrackerError,
  type EventActor,
  type PlanChange,
  type PlanChangeCreated,
  type PlanChangeMilestone,
  type PlanChangeTicketsFor,
  type PlanChangeView,
  type Project,
  type SectionSendResult,
  type Ticket,
  type WaitingPlanChange,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import {
  planChangeApprovalRunning,
  queuedClaim,
  queuePlanApproval,
  requeuePlanApproval,
  type QueuedPlanApprovalOutcome,
} from "./plan-change-queued";
import type { MilestoneService } from "./milestone-service";
import { requireCan } from "./permissions";
import { linkSiblingBlockers } from "./sibling-links";
import type { TicketService } from "./tickets";

/**
 * Plan this change (AI-774, ADR-0311): the one step between Andy's pending section edits
 * (AI-740) and work. One direct model turn (the API's `PlanChangeDraftService`) drafts a
 * `PlanChangeProposal`; it is stored on the project as the one plan change. Andy answers its
 * questions and approves it, or sends it back with a note (a redraft reads the note and the last
 * draft), or discards it (the edits stay).
 *
 * A level above the epic breakdown (ADR-0155): approval sends the edits as the one docs PR, then
 * adds, changes or parks milestones, creates the epics on them and the first epic's tickets, and
 * sends those on (Ready when they meet the Definition of Ready, else Up next:
 * `TicketService.sendOn`, as an approved breakdown does). Later epics get their tickets from auto-plan when each comes up.
 * Approval records each step as it lands, so approving again after a failure resumes. With a
 * queue it finishes in the background (AI-896, ADR-0300): see `approve` and `finishQueued`.
 *
 * Never approved by Autopilot at any level: it is the choice that changes the goal (AI-765).
 */

/** How long an approval holds the plan change, renewed after each record it creates. */
const APPROVAL_LEASE_MS = 2 * 60_000;
/** A draft older than this still `drafting` is treated as stopped (the turn's own deadline). */
const DRAFTING_STALE_MS = 10 * 60_000;
/** Open tickets and epics the prompt lists at most. */
const PROMPT_TICKETS_MAX = 150;
/** Characters of one pending edit the prompt quotes at most. */
const PROMPT_EDIT_MAX = 8_000;

const WAITING: ReadonlySet<PlanChange["status"]> = new Set(["proposed", "approving", "failed"]);

/** Untrusted data as JSON a prompt block holds: `<` escaped so it can't close the block. */
const escapeData = (data: object) => JSON.stringify(data).replace(/</g, "\\u003c");

/** Required questions with no answer yet. */
export function openRequired(change: PlanChange | null): number {
  if (!change?.proposal) return 0;
  return change.proposal.questions.filter((q, i) => q.required && !change.answers[String(i)])
    .length;
}

/**
 * Out of date: a section was edited (or an edit discarded) after the draft was made. Approve is
 * swapped for Redraft until it is drafted again.
 */
export function planChangeOutOfDate(project: Project): boolean {
  const change = project.planChange;
  if (!change || change.status !== "proposed") return false;
  const now = project.pendingSectionChanges;
  if (now.length !== change.sections.length) return true;
  if (now.some((c) => !change.sections.includes(c.sectionId))) return true;
  return now.some((c) => c.at > change.proposedAt);
}

export interface PlanChangeDraftStart {
  project: Project;
  /** The prompt's data block: edits, milestones, epics, open tickets, last draft and note. */
  data: string;
}

export class PlanChangeService {
  private readonly approving = new Set<string>();

  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      | "getProject"
      | "updateProject"
      | "listProjects"
      | "listTickets"
      | "getTicket"
      | "getTicketByKey"
      | "updateTicket"
    >,
    private readonly milestones: Pick<
      MilestoneService,
      "list" | "create" | "update" | "setEpicMilestone"
    >,
    private readonly tickets: Pick<TicketService, "create" | "sendOn">,
    private readonly edits: {
      send(projectId: string, actor: EventActor): Promise<SectionSendResult>;
    },
    options: {
      now?: () => Date;
      /** AI-896 (ADR-0300): where an approval queues its records' creation; null runs it inline. */
      queue?: Pick<WatchdogQueue, "scheduleCheck"> | null;
    } = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.queue = options.queue ?? null;
  }

  private readonly now: () => Date;
  private readonly queue: Pick<WatchdogQueue, "scheduleCheck"> | null;

  /** The plan change and what the page needs to show its buttons. Owner only. */
  async view(projectId: string, actor: EventActor): Promise<PlanChangeView> {
    requireCan(actor, "edit_sections", projectId);
    const project = await this.project(projectId);
    return {
      planChange: project.planChange,
      pendingEdits: project.pendingSectionChanges.length,
      blocked: this.blockedWhy(project),
      openRequired: openRequired(project.planChange),
      outOfDate: planChangeOutOfDate(project),
    };
  }

  /** Why a draft can't start now, or null. */
  private blockedWhy(project: Project): string | null {
    const change = project.planChange;
    if (change?.status === "approving") return "the plan change is being approved";
    if (change?.status === "drafting" && !this.stale(change)) {
      return "the plan change is being drafted";
    }
    if (project.pendingSectionChanges.length === 0) return "no edits to plan";
    if (change?.status === "approved" && !this.editedSince(project, change.decidedAt)) {
      return "these edits are planned: their docs PR is waiting to merge";
    }
    return null;
  }

  /** A pending edit saved after `at` (null: any). */
  private editedSince(project: Project, at: string | null): boolean {
    return project.pendingSectionChanges.some((c) => at === null || c.at > at);
  }

  private stale(change: PlanChange): boolean {
    return this.now().getTime() - Date.parse(change.updatedAt) > DRAFTING_STALE_MS;
  }

  /**
   * Marks the plan change `drafting` and returns the prompt data. `note`: Andy's send-back note,
   * read with the last draft. Refused with no pending edits, or while another draft or an approval
   * runs.
   */
  async startDraft(
    projectId: string,
    actor: EventActor,
    note: string | null,
  ): Promise<PlanChangeDraftStart> {
    requireCan(actor, "edit_sections", projectId);
    const project = await this.project(projectId);
    const blocked = this.blockedWhy(project);
    if (blocked) throw new DomainError("plan_not_decidable", `can't plan this change: ${blocked}`);
    const prior = project.planChange;
    const last =
      prior && prior.status !== "approved" && prior.status !== "discarded" ? prior : null;
    // Try again after a failed send-back redraft keeps Andy's note; a failure's reason never is one.
    const kept = note ?? (prior?.status === "failed" ? (prior.note ?? null) : null);
    const at = this.now().toISOString();
    const drafting: PlanChange = {
      status: "drafting",
      proposal: last?.proposal ?? null,
      sections: project.pendingSectionChanges.map((c) => c.sectionId),
      answers: last?.answers ?? {},
      reason: kept,
      note: kept,
      proposedBy: actor,
      proposedAt: at,
      decidedBy: null,
      decidedAt: null,
      created: null,
      approvalLeaseUntil: null,
      updatedAt: at,
    };
    const stored = await this.tracker.updateProject(projectId, { planChange: drafting });
    return { project: stored, data: await this.promptData(stored, last, kept) };
  }

  private async promptData(
    project: Project,
    last: PlanChange | null,
    note: string | null,
  ): Promise<string> {
    const milestones = await this.milestones.list(project.id);
    const open = (await this.tracker.listTickets(project.id))
      .filter((t) => !t.archived && t.stage !== "done" && t.stage !== "cancelled")
      .slice(0, PROMPT_TICKETS_MAX);
    const keyOf = new Map(open.map((t) => [t.id, t.key]));
    const answers = last?.proposal
      ? last.proposal.questions.flatMap((q, i) => {
          const a = last.answers[String(i)];
          return a ? [{ question: q.question, answer: a }] : [];
        })
      : [];
    return escapeData({
      project: { key: project.key, name: project.name },
      edits: project.pendingSectionChanges.map((c) => ({
        section: c.sectionId,
        markdown: c.markdown.slice(0, PROMPT_EDIT_MAX),
      })),
      milestones: milestones.map((m) => ({
        milestoneId: m.id,
        name: m.name,
        outcome: m.outcome,
        status: m.status,
      })),
      epics: open
        .filter((t) => t.type === "epic")
        .map((t) => ({ key: t.key, title: t.title, milestoneId: t.milestoneId, stage: t.stage })),
      openTickets: open
        .filter((t) => t.type !== "epic")
        .map((t) => ({
          key: t.key,
          title: t.title,
          stage: t.stage,
          epic: t.parentId ? (keyOf.get(t.parentId) ?? null) : null,
        })),
      ...(last?.proposal ? { lastDraft: last.proposal } : {}),
      ...(note ? { sentBackNote: note } : {}),
      ...(answers.length > 0 ? { answers } : {}),
    }).slice(0, PLAN_CHANGE_LIMITS.context * 4);
  }

  /** Stores a checked draft as the waiting plan change; its questions start unanswered. */
  async finishDraft(projectId: string, input: unknown, actor: EventActor): Promise<PlanChange> {
    requireCan(actor, "edit_sections", projectId);
    const proposal = PlanChangeProposal.parse(input);
    const project = await this.project(projectId);
    const change = project.planChange;
    if (!change || change.status !== "drafting") {
      throw new DomainError("plan_not_decidable", "the plan change was discarded while drafting");
    }
    const at = this.now().toISOString();
    const next: PlanChange = {
      ...change,
      status: "proposed",
      proposal,
      answers: {},
      reason: null,
      proposedAt: at,
      updatedAt: at,
    };
    await this.tracker.updateProject(projectId, { planChange: next });
    log("plan change drafted", { projectId, milestones: proposal.milestones.length });
    return next;
  }

  /** The turn failed or was cut off: the page says why and offers Try again. Edits are kept. */
  async failDraft(projectId: string, reason: string): Promise<PlanChange | null> {
    const project = await this.project(projectId);
    const change = project.planChange;
    if (!change || change.status !== "drafting") return change;
    const at = this.now().toISOString();
    const next: PlanChange = {
      ...change,
      status: "failed",
      reason: reason.slice(0, PLAN_CHANGE_LIMITS.reason),
      updatedAt: at,
    };
    await this.tracker.updateProject(projectId, { planChange: next });
    return next;
  }

  /** Answers (or clears, with "") questions of the waiting plan change. Owner only. */
  async answer(projectId: string, input: unknown, actor: EventActor): Promise<PlanChange> {
    requireCan(actor, "edit_sections", projectId);
    const { answers } = PlanChangeAnswers.parse(input);
    const project = await this.project(projectId);
    const change = this.waitingOf(project);
    const count = change.proposal?.questions.length ?? 0;
    const merged = { ...change.answers };
    for (const [k, v] of Object.entries(answers)) {
      if (Number(k) >= count) {
        throw new DomainError("invalid_field", `no question ${Number(k) + 1}`);
      }
      if (v.trim() === "") delete merged[k];
      else merged[k] = v.trim();
    }
    const next = { ...change, answers: merged, updatedAt: this.now().toISOString() };
    await this.tracker.updateProject(projectId, { planChange: next });
    return next;
  }

  /** Drops the waiting (or failed) plan change; the edits stay. Owner only. */
  async discard(projectId: string, actor: EventActor): Promise<PlanChange> {
    requireCan(actor, "edit_sections", projectId);
    const project = await this.project(projectId);
    const change = project.planChange;
    if (!change || !["proposed", "failed", "drafting"].includes(change.status)) {
      throw new DomainError("plan_not_decidable", "no plan change to discard");
    }
    const at = this.now().toISOString();
    const next: PlanChange = {
      ...change,
      status: "discarded",
      decidedBy: actor,
      decidedAt: at,
      updatedAt: at,
    };
    await this.tracker.updateProject(projectId, { planChange: next });
    return next;
  }

  /**
   * Approves: the docs PR, then the milestones, epics and first tickets, each recorded as it lands
   * so approving again resumes. Refused while a required question is open or the plan change is
   * out of date. Owner only; never Autopilot.
   *
   * AI-896 (ADR-0300): with a queue, approval records the claim (`approving`, `approvalQueuedAt`
   * set, no lease), queues the rest (`finishQueued`) and returns the claim at once. No queue, or
   * the queue call failed: the records are created before it returns.
   */
  async approve(projectId: string, actor: EventActor): Promise<PlanChange> {
    requireCan(actor, "edit_sections", projectId);
    return this.exclusive(projectId, () => this.approveOnce(projectId, actor));
  }

  /** One approval per project at a time in this instance (a double click, two tabs, a callback). */
  private async exclusive<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    if (this.approving.has(projectId)) {
      throw new DomainError("plan_not_decidable", "an approval of this plan change is running");
    }
    this.approving.add(projectId);
    try {
      return await work();
    } finally {
      this.approving.delete(projectId);
    }
  }

  private async approveOnce(projectId: string, actor: EventActor): Promise<PlanChange> {
    const project = await this.project(projectId);
    const stored = project.planChange;
    const resuming = stored?.status === "approving";
    if (!stored?.proposal || (stored.status !== "proposed" && !resuming)) {
      throw new DomainError("plan_not_decidable", "no plan change waits for approval");
    }
    const now = this.now();
    refuseUnapprovable(project, stored, now);
    const at = now.toISOString();
    const claim: PlanChange = {
      ...stored,
      status: "approving",
      decidedBy: stored.decidedBy ?? actor,
      decidedAt: stored.decidedAt ?? at,
      created: stored.created ?? {
        pullRequest: null,
        milestoneIds: [],
        epicIds: [],
        ticketIds: [],
        sentOn: false,
      },
      approvalQueuedAt: null,
      updatedAt: at,
    };
    if (this.queue) {
      // AI-896: the claim, with no lease (no worker yet): the callback takes one when it runs.
      // A stamp-checked write only one caller wins, in any instance.
      const queued: PlanChange = { ...claim, approvalQueuedAt: at, approvalLeaseUntil: null };
      await this.write(projectId, queued, stored);
      if (await queuePlanApproval(this.queue, projectId, at)) return queued;
      // The queue call failed: the approval runs here, as it does with no queue.
      return this.run(projectId, queued, { ...queued, approvalQueuedAt: null }, resuming);
    }
    return this.run(projectId, stored, claim, resuming);
  }

  /**
   * AI-896: the queued approval's callback. Finishes the claimed approval as the actor who
   * approved, whose access is checked again; it never creates a record twice (each is recorded as
   * it lands, under the lease, and a resume reuses one created but not recorded). Nothing queued:
   * nothing to do. A live lease (another worker, or a stopped one's) queues one more callback at
   * its end, for 30 minutes after the approval was queued. A failure throws, so the queue retries.
   */
  async finishQueued(projectId: string): Promise<QueuedPlanApprovalOutcome> {
    const stored = queuedClaim((await this.tracker.getProject(projectId))?.planChange);
    if (!stored) return "not_queued";
    const now = this.now().getTime();
    const leaseEnd = stored.approvalLeaseUntil ? Date.parse(stored.approvalLeaseUntil) : 0;
    if (leaseEnd > now || this.approving.has(projectId)) {
      // At the lease's end; this instance's own run (no lease yet) gets a lease's length.
      const at = leaseEnd > now ? leaseEnd : now + APPROVAL_LEASE_MS;
      return requeuePlanApproval(this.queue, projectId, stored, at);
    }
    requireCan(stored.decidedBy, "edit_sections", projectId);
    // Resuming: an earlier delivery may have created a record it didn't save.
    await this.exclusive(projectId, () => this.run(projectId, stored, stored, true));
    return "approved";
  }

  /**
   * Every write is guarded on the plan change as last read or written: of two approvals racing
   * (two servers), one takes the lease and the other is refused before it creates anything; an
   * approval whose lease another took over stops at its next step.
   */
  private async write(projectId: string, next: PlanChange, was: PlanChange): Promise<void> {
    try {
      await this.tracker.updateProject(projectId, { planChange: next }, (p) =>
        sameChange(p.planChange, was),
      );
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        throw new DomainError(
          "plan_not_decidable",
          "the plan change changed just now: reload and try again",
        );
      }
      throw err;
    }
  }

  /**
   * Takes the lease on `read` (written as `claim` plus the lease), then creates the docs PR,
   * milestones, epics and first tickets, recording each as it lands.
   */
  private async run(
    projectId: string,
    read: PlanChange,
    claim: PlanChange,
    resuming: boolean,
  ): Promise<PlanChange> {
    const proposal = claim.proposal;
    const by = claim.decidedBy;
    if (!proposal || !by || !claim.created) throw new Error("plan change approval has no claim");
    let done: PlanChangeCreated = claim.created;
    let current: PlanChange = {
      ...claim,
      approvalLeaseUntil: this.leaseUntil(),
      updatedAt: this.now().toISOString(),
    };
    const save = async (step: Partial<PlanChangeCreated>) => {
      done = { ...done, ...step };
      const was = current;
      current = {
        ...current,
        created: done,
        approvalLeaseUntil: this.leaseUntil(),
        updatedAt: this.now().toISOString(),
      };
      await this.write(projectId, current, was);
    };
    await this.write(projectId, current, read);
    // On resume, a record made just before a crash (before its step was saved) is reused, not
    // made again: one made since the approval began, with the same name, not yet recorded.
    const since = resuming ? (claim.decidedAt ?? claim.updatedAt) : null;
    const leftovers = since ? await this.leftovers(projectId, since) : null;
    try {
      // 1. The edits as the one docs PR.
      if (!done.pullRequest) {
        const sent = await this.edits.send(projectId, by);
        if (sent.status !== "nothing_to_send") await save({ pullRequest: sent.pullRequest });
      }
      // 2. Milestones: add, change or park.
      for (const [i, m] of proposal.milestones.entries()) {
        if (i < done.milestoneIds.length) continue;
        const id = await this.applyMilestone(projectId, m, by, leftovers, done.milestoneIds);
        await save({ milestoneIds: [...done.milestoneIds, id] });
      }
      // 3. The new epics on their milestones.
      const epics = proposal.milestones.flatMap((m, i) => m.epics.map((e) => ({ e, i })));
      for (const [k, { e, i }] of epics.entries()) {
        if (k < done.epicIds.length) continue;
        const milestoneId = done.milestoneIds[i];
        if (!milestoneId) throw new Error("plan change approval lost its milestone");
        const epic =
          leftovers?.ticket("epic", e.title, null, done.epicIds) ??
          (await this.tickets.create(
            projectId,
            { type: "epic", title: e.title, body: e.outcome, outcome: e.outcome },
            by,
          ));
        await this.milestones.setEpicMilestone(projectId, epic.id, milestoneId, by);
        await save({ epicIds: [...done.epicIds, epic.id] });
      }
      // 4. The first epic's tickets, then sent on.
      const made = await this.createTickets(projectId, proposal, done, by, leftovers, (ticketIds) =>
        save({ ticketIds }),
      );
      if (!done.sentOn) {
        await linkSiblingBlockers(this.tracker, proposal.tickets, made, new Set(), by);
        await this.tickets.sendOn(made, by);
        await save({ sentOn: true });
      }
      const was = current;
      current = {
        ...current,
        status: "approved",
        approvalLeaseUntil: null,
        approvalQueuedAt: null,
      };
      await this.write(projectId, current, was);
      log("plan change approved", {
        projectId,
        milestones: done.milestoneIds.length,
        epics: done.epicIds.length,
        tickets: made.length,
      });
      return current;
    } catch (err) {
      // Free the lease so approving again resumes at once; best effort (it runs out anyway).
      // Only while the lease is still this approval's.
      await this.tracker
        .updateProject(projectId, { planChange: { ...current, approvalLeaseUntil: null } }, (p) =>
          sameChange(p.planChange, current),
        )
        .catch(() => undefined);
      throw err;
    }
  }

  /** Adds (approved), renames and rewords, or parks one milestone; returns its id. */
  private async applyMilestone(
    projectId: string,
    m: PlanChangeMilestone,
    by: EventActor,
    leftovers: Leftovers | null,
    recorded: readonly string[],
  ): Promise<string> {
    const reason = "From an approved plan change";
    if (m.milestoneId === null) {
      const left = leftovers?.milestone(m.name, recorded);
      if (left) return left;
      const made = await this.milestones.create(
        projectId,
        { name: m.name, outcome: m.outcome, status: "approved" },
        by,
        reason,
      );
      return made.id;
    }
    const patch =
      m.action === "drop" ? { status: "parked" as const } : { name: m.name, outcome: m.outcome };
    return (await this.milestones.update(projectId, m.milestoneId, patch, by, reason)).id;
  }

  private async createTickets(
    projectId: string,
    proposal: PlanChangeProposal,
    done: PlanChangeCreated,
    by: EventActor,
    leftovers: Leftovers | null,
    record: (ticketIds: string[]) => Promise<void>,
  ): Promise<Ticket[]> {
    const made: Ticket[] = [];
    for (const id of done.ticketIds) {
      const t = await this.tracker.getTicket(projectId, id);
      if (!t) throw new WorkTrackerError("not_found", `ticket ${id} not found`);
      made.push(t);
    }
    const target = proposal.ticketsFor;
    if (proposal.tickets.length === made.length || !target) return made;
    const parentId = await this.parentOf(projectId, target, done);
    for (const [i, d] of proposal.tickets.entries()) {
      if (i < made.length) continue;
      const left = leftovers?.ticket(
        d.type,
        d.title,
        parentId,
        made.map((x) => x.id),
      );
      const t =
        left ??
        (await this.tickets.create(
          projectId,
          {
            type: d.type,
            title: d.title,
            body: d.body,
            parentId,
            acceptanceCriteria: d.acceptanceCriteria,
            size: d.size,
            sizeReason: d.sizeReason,
            touches: d.touches,
          },
          by,
        ));
      made.push(t);
      await record(made.map((x) => x.id));
    }
    return made;
  }

  private async parentOf(
    projectId: string,
    target: PlanChangeTicketsFor,
    done: PlanChangeCreated,
  ): Promise<string> {
    if (target.kind === "new") {
      const first = done.epicIds[0];
      if (!first) throw new DomainError("not_acceptable", "the plan change created no epic");
      return first;
    }
    const epic = await this.tracker.getTicketByKey(projectId, target.epicKey);
    if (!epic || epic.type !== "epic" || epic.archived) {
      throw new DomainError("not_acceptable", `${target.epicKey} is not an open epic`);
    }
    return epic.id;
  }

  /** Milestones and tickets made since `since`, for a resumed approval to reuse. */
  private async leftovers(projectId: string, since: string): Promise<Leftovers> {
    const [milestones, tickets] = await Promise.all([
      this.milestones.list(projectId),
      this.tracker.listTickets(projectId),
    ]);
    const fresh = tickets.filter((t) => !t.archived && t.createdAt >= since);
    return {
      milestone: (name, recorded) =>
        milestones.find((m) => m.createdAt >= since && m.name === name && !recorded.includes(m.id))
          ?.id ?? null,
      ticket: (type, title, parentId, recorded) =>
        fresh.find(
          (t) =>
            t.type === type &&
            t.title === title &&
            (parentId === null || t.parentId === parentId) &&
            !recorded.includes(t.id),
        ) ?? null,
    };
  }

  /** Plan changes waiting for Andy, one row per project, for the Needs-you inbox. */
  async waiting(): Promise<WaitingPlanChange[]> {
    const out: WaitingPlanChange[] = [];
    for (const project of await this.tracker.listProjects()) {
      const change = project.planChange;
      if (!change || !WAITING.has(change.status)) continue;
      out.push({
        projectId: project.id,
        projectKey: project.key,
        status: change.status,
        summary:
          change.status === "failed"
            ? `Drafting stopped: ${change.reason ?? "no reason given"}`
            : (change.proposal?.summary ?? ""),
        openRequired: openRequired(change),
      });
    }
    return out;
  }

  private waitingOf(project: Project): PlanChange {
    const change = project.planChange;
    if (!change?.proposal || change.status !== "proposed") {
      throw new DomainError("plan_not_decidable", "no plan change waits for Andy");
    }
    return change;
  }

  private leaseUntil(): string {
    return new Date(this.now().getTime() + APPROVAL_LEASE_MS).toISOString();
  }

  private async project(projectId: string): Promise<Project> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    return project;
  }
}

/**
 * Why approving `stored` now is refused, thrown: a worker holds the lease or a queued approval
 * hasn't started yet (AI-896); or, for a fresh approval, a required question is open or a section
 * changed since the draft.
 */
function refuseUnapprovable(project: Project, stored: PlanChange, now: Date): void {
  if (stored.status === "approving") {
    if (!planChangeApprovalRunning(stored, now)) return;
    throw new DomainError(
      "plan_not_decidable",
      "an approval of this plan change is running: try again in a few minutes",
    );
  }
  const open = openRequired(stored);
  if (open > 0) {
    throw new DomainError(
      "plan_not_decidable",
      `answer the ${open} required question${open === 1 ? "" : "s"} first`,
    );
  }
  if (planChangeOutOfDate(project)) {
    throw new DomainError(
      "plan_not_decidable",
      "a section changed since this was drafted: redraft it first",
    );
  }
}

/** Records a resumed approval may reuse; each lookup skips ids already recorded. */
interface Leftovers {
  milestone(name: string, recorded: readonly string[]): string | null;
  ticket(
    type: Ticket["type"],
    title: string,
    parentId: string | null,
    recorded: readonly string[],
  ): Ticket | null;
}

/** The stored plan change is still the one this approval last read or wrote. */
function sameChange(stored: PlanChange | null | undefined, was: PlanChange): boolean {
  return stored?.status === was.status && stored.updatedAt === was.updatedAt;
}

function log(message: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ severity: "INFO", message, ...fields }));
}
