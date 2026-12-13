import {
  MILESTONE_INTERVIEW_LIMITS,
  type AutopilotInterviewCopy,
  NewTicket,
  WorkTrackerError,
  type EventActor,
  type MilestoneInterview,
  type MilestoneInterviewAccept,
  type MilestoneInterviewAcceptResult,
  type MilestoneInterviewProposal,
  type Project,
  type Ticket,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import {
  interviewSettled,
  milestoneAcceptRunning,
  milestoneInterviewProblem,
} from "./milestone-interview";
import type { MilestoneService } from "./milestone-service";
import { sendOn } from "./send-on";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import { mergeSettled } from "./settled-answers";
import { linkSiblingBlockers } from "./sibling-links";
import type { TicketService } from "./tickets";

/**
 * Accepting a milestone interview (AI-452, ADR-0182): Andy's one step that turns the stored
 * proposal into tickets. Each epic is created and attached to the milestone, each story under
 * its epic, sibling blockers are linked, then each story is sent on (AI-639: Ready when it meets
 * the Definition of Ready, else Up next), so auto-build and auto-refine take them without
 * another click. The proposal's spec and the interview's answers (AI-576) are stored on the
 * milestone, then the interview is removed.
 *
 * Once only: the accept is claimed with a write that checks the stored interview in the same
 * atomic step, so one caller wins in any instance, and a lease keeps a second out while it runs.
 * Resumable: each ticket is recorded on the interview as it lands, so accepting again after a
 * failure carries on from the next one and creates none twice.
 *
 * Cap (ADR-0028): one accept creates at most `epics × (stories + 1)` tickets (42), the
 * proposal's own limits, checked again here before anything is created.
 *
 * In the background (AI-893): with a queue, Andy's `start` only checks the proposal, claims the
 * accept (`queuedAt`) and queues a callback, then returns; the callback's `finish` creates the
 * tickets. Andy's part is done at the click, so he never waits for the tickets.
 */

const L = MILESTONE_INTERVIEW_LIMITS;
/** How long a running accept holds the interview after its last recorded ticket. */
export const MILESTONE_ACCEPT_LEASE_MS = 2 * 60_000;
/** How long after an accept starts its callbacks still look again on their own (AI-893). */
export const MILESTONE_ACCEPT_FOLLOW_MS = 30 * 60_000;
/** The reason the milestone's change log shows for the epics and the spec. */
export const MILESTONE_ACCEPT_REASON = "Accepted from the milestone interview";

type Epic = MilestoneInterviewProposal["epics"][number];

const epicInput = (e: Epic): NewTicket => ({
  type: "epic",
  title: e.title,
  body: e.body,
  outcome: e.outcome,
  acceptanceCriteria: e.acceptanceCriteria,
});
const storyInput = (s: Epic["stories"][number], parentId: string): NewTicket => ({
  type: s.type,
  title: s.title,
  body: s.body,
  parentId,
  acceptanceCriteria: s.acceptanceCriteria,
  size: s.size,
  sizeReason: s.sizeReason,
  touches: s.touches,
});

/** Why `proposal` can't be accepted, or null: checked before anything is created. */
export function milestoneInterviewAcceptProblem(
  proposal: MilestoneInterviewProposal | null,
): string | null {
  if (!proposal) return "there is no proposal to accept yet";
  if (proposal.epics.length === 0) {
    return "the proposal has no epics yet: answer Claude's questions first";
  }
  if (proposal.epics.length > L.epics) {
    return `the proposal has ${proposal.epics.length} epics; one accept creates at most ${L.epics}`;
  }
  for (const [i, e] of proposal.epics.entries()) {
    if (e.stories.length > L.stories) {
      return `epic ${i + 1} has ${e.stories.length} tickets; one accept creates at most ${L.stories} per epic`;
    }
    const inputs = [epicInput(e), ...e.stories.map((s) => storyInput(s, "epic"))];
    for (const [j, input] of inputs.entries()) {
      const parsed = NewTicket.safeParse(input);
      if (!parsed.success) {
        const field = parsed.error.issues[0]?.path.join(".") || "ticket";
        const what = j === 0 ? `epic ${i + 1}` : `epic ${i + 1}, ticket ${j}`;
        return `${what} ("${input.title}") can't be created: its ${field} failed the ticket check`;
      }
    }
  }
  return null;
}

/** What a queued callback did (AI-893): created the rest, nothing left, or left it alone. */
export type MilestoneAcceptFinish = "accepted" | "nothing" | "running" | "refused";

function log(
  message: string,
  fields: Record<string, unknown>,
  severity: "INFO" | "WARNING" = "INFO",
) {
  console.log(JSON.stringify({ severity, message, component: "milestone-interview", ...fields }));
}

export class MilestoneInterviewAccepts {
  /** Projects with an accept running in this instance (a double click, two tabs). */
  private readonly running = new Set<string>();

  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "updateProject" | "getTicket" | "listTickets" | "listEvents" | "updateTicket"
    >,
    private readonly tickets: Pick<TicketService, "create" | "move" | "setUpNext">,
    private readonly milestones: Pick<MilestoneService, "list" | "setEpicMilestone" | "update">,
    private readonly now: () => Date = () => new Date(),
    /** AI-893: where Andy's accept queues its ticket creation; null runs it inline. */
    private readonly queue: Pick<WatchdogQueue, "scheduleCheck"> | null = null,
  ) {}

  /**
   * Andy's accept (AI-893): with a queue, checks and claims it, queues the ticket creation and
   * returns at once (`queued`); without one, or if queueing fails, accepts inline as `accept`.
   * Refused, with nothing claimed, as `accept` refuses.
   */
  async start(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
  ): Promise<MilestoneInterviewAcceptResult> {
    if (!this.queue) return this.accept(projectId, milestoneId, actor);
    requireCan(actor, "start_run", projectId);
    requireCan(actor, "accept_interview", projectId);
    if (this.running.has(projectId)) throw running();
    this.running.add(projectId);
    try {
      const { stored, milestone, before } = await this.acceptable(projectId, milestoneId);
      if (milestoneAcceptRunning(before, this.now())) throw running();
      const at = this.now().toISOString();
      const claim: MilestoneInterviewAccept = before
        ? { ...before, leaseUntil: null, queuedAt: at }
        : {
            by: actor,
            // Equal to `queuedAt` only on a fresh claim: no ticket can exist yet (`resumes`).
            startedAt: at,
            leaseUntil: null,
            queuedAt: at,
            ticketIds: [],
            milestoneBefore: { spec: milestone.spec ?? null, settled: milestone.settled ?? null },
            actionId: null,
          };
      await this.claim(projectId, milestoneId, stored, claim, before);
      try {
        await this.queue.scheduleCheck({ kind: "interview_accept", projectId, milestoneId, at });
      } catch (err) {
        // The click still finishes the job: inline, from the claim just written.
        log(
          "milestone accept not queued; accepting inline",
          { projectId, milestoneId, error: err instanceof Error ? err.message : String(err) },
          "WARNING",
        );
        return await this.acceptOnce(projectId, milestoneId, actor, null);
      }
      log("milestone interview accept queued", { projectId, milestoneId });
      return { epics: [], queued: true };
    } finally {
      this.running.delete(projectId);
    }
  }

  /**
   * The queued callback (AI-893): creates the rest of a claimed accept as the actor who
   * accepted. Nothing to do once the interview is gone; leaves one another worker holds alone; a
   * refusal (the milestone changed since) is logged and the accept waits for Andy to retry or
   * start over. Other errors throw, so the queue delivers it again.
   */
  async finish(projectId: string, milestoneId: string): Promise<MilestoneAcceptFinish> {
    const project = await this.tracker.getProject(projectId);
    const accept =
      project?.milestoneInterview?.milestoneId === milestoneId
        ? project.milestoneInterview.accept
        : null;
    if (!accept) return "nothing";
    const lease = accept.leaseUntil ? Date.parse(accept.leaseUntil) : 0;
    if (this.running.has(projectId) || lease > this.now().getTime()) {
      // Held: by a live worker, or by a failed attempt that couldn't free its lease. Look again
      // once it runs out, so a stranded accept still finishes without Andy.
      await this.requeue(projectId, milestoneId, accept, Math.max(lease, this.now().getTime()));
      return "running";
    }
    this.running.add(projectId);
    try {
      await this.acceptOnce(projectId, milestoneId, accept.by, accept.actionId ?? null);
      return "accepted";
    } catch (err) {
      if (err instanceof DomainError) {
        log("queued milestone accept refused", { projectId, milestoneId, reason: err.message });
        return "refused";
      }
      // The queue retries too; this covers a lease the failed attempt couldn't free.
      await this.requeue(projectId, milestoneId, accept, this.now().getTime());
      throw err;
    } finally {
      this.running.delete(projectId);
    }
  }

  /**
   * Queues one more callback a lease after `from` (AI-893), while the accept is under
   * `MILESTONE_ACCEPT_FOLLOW_MS` old: a cap, so a broken accept stops retrying and waits for
   * Andy's Accept again. Best effort: the queue's own retries still apply.
   */
  private async requeue(
    projectId: string,
    milestoneId: string,
    accept: MilestoneInterviewAccept,
    from: number,
  ): Promise<void> {
    if (!this.queue) return;
    if (Date.parse(accept.startedAt) + MILESTONE_ACCEPT_FOLLOW_MS < this.now().getTime()) return;
    const at = new Date(from + MILESTONE_ACCEPT_LEASE_MS + 1_000).toISOString();
    await this.queue
      .scheduleCheck({ kind: "interview_accept", projectId, milestoneId, at })
      .catch(() => undefined);
  }

  /**
   * Creates the proposal's epics and stories on `milestoneId` and removes the interview. Owner
   * only. Refused, with nothing created and the draft kept, when there is nothing to accept, the
   * milestone isn't approved any more, the proposal fails a ticket check or a cap, or an accept
   * is running. After a failure part way, the same call creates the rest.
   */
  async accept(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
    /** AI-758: the Autopilot action accepting it, recorded on a new accept for its Undo. */
    actionId: string | null = null,
  ): Promise<MilestoneInterviewAcceptResult> {
    requireCan(actor, "start_run", projectId);
    // AI-758: its own permission, so Autopilot may accept without changing milestones otherwise.
    requireCan(actor, "accept_interview", projectId);
    if (this.running.has(projectId)) throw running();
    this.running.add(projectId);
    try {
      return await this.acceptOnce(projectId, milestoneId, actor, actionId);
    } finally {
      this.running.delete(projectId);
    }
  }

  /** The stored interview, milestone and any earlier accept, or why it can't be accepted. */
  private async acceptable(projectId: string, milestoneId: string) {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const stored = project.milestoneInterview;
    if (!stored || stored.milestoneId !== milestoneId) {
      throw refused("this milestone has no interview to accept");
    }
    const milestone = (await this.milestones.list(projectId)).find((m) => m.id === milestoneId);
    if (!milestone) throw new WorkTrackerError("not_found", `milestone ${milestoneId} not found`);
    const problem =
      milestoneInterviewProblem(milestone) ??
      milestoneInterviewAcceptProblem(stored.draft?.proposal ?? null);
    if (problem) throw refused(problem);
    const before = stored.accept;
    if (before?.leaseUntil && Date.parse(before.leaseUntil) > this.now().getTime()) {
      throw running();
    }
    return { project, stored, milestone, draft: stored.draft!, before };
  }

  /**
   * The claim: written only if the interview is still the one read, in one atomic step, before
   * any ticket is created. Its lease (or `queuedAt`) keeps a second caller out.
   */
  private async claim(
    projectId: string,
    milestoneId: string,
    stored: MilestoneInterview,
    accept: MilestoneInterviewAccept,
    before: MilestoneInterviewAccept | null,
  ): Promise<void> {
    const rev = stored.chat.rev;
    await this.write(
      projectId,
      { ...stored, accept },
      (p) =>
        p.milestoneInterview?.milestoneId === milestoneId &&
        p.milestoneInterview.chat.rev === rev &&
        p.milestoneInterview.draft?.runId === stored.draft!.runId &&
        sameAccept(p.milestoneInterview.accept, before),
    );
  }

  private async acceptOnce(
    projectId: string,
    milestoneId: string,
    actor: EventActor,
    actionId: string | null,
  ): Promise<MilestoneInterviewAcceptResult> {
    const { project, stored, milestone, draft, before } = await this.acceptable(
      projectId,
      milestoneId,
    );
    const proposal = draft.proposal;
    let accept: MilestoneInterviewAccept = before
      ? { ...before, leaseUntil: this.leaseUntil(), queuedAt: null }
      : {
          by: actor,
          startedAt: this.now().toISOString(),
          leaseUntil: this.leaseUntil(),
          ticketIds: [],
          milestoneBefore: { spec: milestone.spec ?? null, settled: milestone.settled ?? null },
          actionId,
        };
    await this.claim(projectId, milestoneId, stored, accept, before);
    const held = (a: MilestoneInterviewAccept) => (p: Project) =>
      p.milestoneInterview?.milestoneId === milestoneId &&
      sameAccept(p.milestoneInterview.accept, a);
    try {
      const made = await this.createTickets(
        projectId,
        milestoneId,
        proposal,
        accept,
        resumes(before),
        async (next) => {
          await this.write(projectId, { ...stored, accept: next }, held(accept));
          accept = next;
        },
      );
      const result: MilestoneInterviewAcceptResult = { epics: [], queued: false };
      let at = 0;
      for (const e of proposal.epics) {
        const epic = made[at]!;
        const stories = made.slice(at + 1, at + 1 + e.stories.length);
        at += 1 + e.stories.length;
        // Each epic was attached as it was created; this pass catches one moved off since.
        await this.milestones.setEpicMilestone(
          projectId,
          epic.id,
          milestoneId,
          accept.by,
          MILESTONE_ACCEPT_REASON,
          undefined,
          "accept_interview",
        );
        await linkSiblingBlockers(this.tracker, e.stories, stories, new Set(), accept.by);
        result.epics.push({ ...named(epic), stories: stories.map(named) });
      }
      // AI-639: after blockers are linked, so a story never builds ahead of its sibling. Before
      // the interview goes, so an accept that fails here resumes and sends on the rest.
      await sendOn(this.tracker, this.tickets, made, accept.by);
      // AI-576: the interview's answers outlive it, so its epics' breakdowns never re-ask them.
      const settled = mergeSettled(milestone.settled, interviewSettled(draft));
      await this.milestones.update(
        projectId,
        milestoneId,
        { spec: proposal.spec, ...(settled.length > 0 ? { settled } : {}) },
        accept.by,
        MILESTONE_ACCEPT_REASON,
        undefined,
        "accept_interview",
      );
      // Last: the interview goes only once everything it promised exists. AI-758: Autopilot's
      // accept keeps it, in the same write, for its Undo (one copy per project).
      const copy: AutopilotInterviewCopy | null =
        accept.by === AUTOPILOT_ACTOR
          ? {
              interview: { ...stored, accept: { ...accept, leaseUntil: null } },
              before: accept.milestoneBefore ?? {
                spec: milestone.spec ?? null,
                settled: milestone.settled ?? null,
              },
              acceptedAt: this.now().toISOString(),
            }
          : null;
      // Any later accept on the milestone drops an older Autopilot copy of it: its Undo would put
      // back a spec and settled answers this accept has since replaced.
      const stale = project.autopilotInterview?.interview.milestoneId === milestoneId;
      await this.tracker.updateProject(
        projectId,
        {
          milestoneInterview: null,
          ...(copy ? { autopilotInterview: copy } : stale ? { autopilotInterview: null } : {}),
        },
        held(accept),
      );
      log("milestone interview accepted", {
        projectId,
        milestoneId,
        epics: proposal.epics.length,
        tickets: made.length,
      });
      return result;
    } catch (err) {
      // Free the lease so accepting again resumes at once; best effort (it runs out anyway).
      await this.tracker
        .updateProject(
          projectId,
          { milestoneInterview: { ...stored, accept: { ...accept, leaseUntil: null } } },
          held(accept),
        )
        .catch(() => undefined);
      throw err;
    }
  }

  /**
   * Creates the proposal's tickets not yet recorded, in order (each epic, then its stories),
   * recording each as it lands. When resuming, a ticket an earlier attempt created but didn't
   * record is found and recorded instead: one the accepter created since the accept started,
   * with the same title and body in the same place. An older ticket is never adopted.
   */
  private async createTickets(
    projectId: string,
    milestoneId: string,
    proposal: MilestoneInterviewProposal,
    start: MilestoneInterviewAccept,
    resuming: boolean,
    record: (next: MilestoneInterviewAccept) => Promise<void>,
  ): Promise<Ticket[]> {
    let accept = start;
    const made: Ticket[] = [];
    for (const id of accept.ticketIds) {
      const t = await this.tracker.getTicket(projectId, id);
      if (!t) throw new WorkTrackerError("not_found", `ticket ${id} not found`);
      made.push(t);
    }
    const plan = proposal.epics.flatMap((e) => [
      { epic: e, story: null },
      ...e.stories.map((s) => ({ epic: e, story: s })),
    ]);
    const orphans: Ticket[] = [];
    if (resuming && made.length < plan.length) {
      const candidates = (await this.tracker.listTickets(projectId)).filter(
        (t) => t.createdAt >= accept.startedAt && !accept.ticketIds.includes(t.id),
      );
      for (const t of candidates) {
        const [created] = await this.tracker.listEvents(projectId, t.id);
        if (created?.kind === "created" && created.actor === accept.by) orphans.push(t);
      }
    }
    let parent: Ticket | null = null;
    for (const [i, item] of plan.entries()) {
      if (i < made.length) {
        if (!item.story) parent = made[i]!;
        continue;
      }
      const input = item.story ? storyInput(item.story, parent!.id) : epicInput(item.epic);
      const found = orphans.findIndex(
        (t) =>
          t.title === input.title &&
          t.body === input.body &&
          (t.type === "epic") === (item.story === null) &&
          (t.parentId ?? null) === (input.parentId ?? null),
      );
      const ticket =
        (found >= 0 ? orphans.splice(found, 1)[0] : undefined) ??
        (await this.tickets.create(projectId, input, accept.by));
      if (!item.story) {
        // On the milestone before its stories exist: an accept that stops here, or is started
        // over, leaves every created ticket in place.
        parent = await this.milestones.setEpicMilestone(
          projectId,
          ticket.id,
          milestoneId,
          accept.by,
          MILESTONE_ACCEPT_REASON,
          undefined,
          "accept_interview",
        );
      }
      made.push(item.story ? ticket : parent!);
      const next = {
        ...accept,
        ticketIds: [...accept.ticketIds, made[made.length - 1]!.id],
        leaseUntil: this.leaseUntil(),
      };
      await record(next);
      accept = next;
    }
    return made;
  }

  /** A guarded write of the interview; losing the check is a refusal, never a second accept. */
  private async write(
    projectId: string,
    interview: MilestoneInterview,
    ifCurrent: (p: Project) => boolean,
  ): Promise<void> {
    try {
      await this.tracker.updateProject(projectId, { milestoneInterview: interview }, ifCurrent);
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        throw refused("the interview changed just now: try again");
      }
      throw err;
    }
  }

  private leaseUntil(): string {
    return new Date(this.now().getTime() + MILESTONE_ACCEPT_LEASE_MS).toISOString();
  }
}

const named = (t: Ticket) => ({ id: t.id, key: t.key, title: t.title });
const refused = (why: string) => new DomainError("not_acceptable", why);
const running = () => refused("the proposal is being accepted: try again in a few minutes");

function sameAccept(
  a: MilestoneInterviewAccept | null | undefined,
  b: MilestoneInterviewAccept | null,
): boolean {
  if (!a || !b) return !a && !b;
  return (
    a.startedAt === b.startedAt &&
    a.leaseUntil === b.leaseUntil &&
    (a.queuedAt ?? null) === (b.queuedAt ?? null) &&
    a.ticketIds.length === b.ticketIds.length
  );
}

/**
 * Whether an earlier attempt may have created a ticket it didn't record, so creating looks for
 * one first. Not for a fresh queued claim no worker has taken yet (AI-893): that scan reads the
 * whole project.
 */
function resumes(before: MilestoneInterviewAccept | null): boolean {
  if (!before) return false;
  return !(
    before.queuedAt &&
    before.queuedAt === before.startedAt &&
    before.ticketIds.length === 0
  );
}
