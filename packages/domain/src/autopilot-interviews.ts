import {
  AUTOPILOT_LOG_MAX,
  AutopilotAction,
  configChangeId,
  milestoneInterviewQuestions,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  type Milestone,
  type MilestoneInterview,
  type Project,
  type Ticket,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionsInLastDay,
  undoneSubjects,
  type AutopilotContext,
} from "./autopilot";
import { AUTOPILOT_DRAFT_GRACE_MS } from "./autopilot-drafts";
import { UNSTARTED } from "./epic-breakdown-approval";
import { DomainError } from "./errors";
import { milestoneInterviewProblem } from "./milestone-interview";
import {
  milestoneInterviewAcceptProblem,
  type MilestoneInterviewAccepts,
} from "./milestone-interview-accept";
import type { MilestoneService } from "./milestone-service";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import type { TicketService } from "./tickets";

/**
 * Autopilot on milestone interviews (AI-758, ADR-0269). A milestone interview whose draft has
 * epics, no open required question and no answers waiting for a redraft is accepted as
 * `autopilot` once it has waited the same grace period as an epic breakdown (6 hours): the draft
 * already uses each optional question's recommendation. Its epics and stories are created on the
 * milestone, as Andy's accept does (`MilestoneInterviewAccepts`).
 *
 * Accepting removes the interview, so Autopilot's accept keeps it on the project instead
 * (`Project.autopilotInterview`, one per project), with the milestone's spec and settled answers
 * as they were. Undo cancels and archives the created epics and stories (refused once any started
 * building), puts the milestone's spec back and the interview back waiting for Andy.
 *
 * Triggered by a queued check at the end of each new draft's grace period, and on every
 * Autopilot pass (a deploy, a commit on main, a task ending) for a draft that waited longer.
 */

/** The facts the rule reads about a waiting interview (the inbox's row carries them too). */
export interface InterviewFacts {
  milestoneId: string;
  draftedAt: string;
  /** Epics the draft proposes. */
  epics: number;
  requiredOpen: number;
  /** Answers Andy gave that no redraft has used yet. */
  answered: number;
  /** Why the draft can't be accepted as it stands (no epics, milestone not approved); null: it can. */
  problem: string | null;
  /** Open optional questions, each with the recommendation the draft uses. */
  optionalOpen: { question: string; recommended: string }[];
}

/** What Autopilot does with a waiting interview. */
export type InterviewChoice =
  { act: true; kind: "accept_interview"; reason: string } | { act: false; why: AutopilotAskReason };

/** When the draft's grace period ends. */
export function interviewGraceEnds(facts: Pick<InterviewFacts, "draftedAt">): Date {
  return new Date(Date.parse(facts.draftedAt) + AUTOPILOT_DRAFT_GRACE_MS);
}

/** The rule's facts from a stored interview and its milestone; null when no draft waits. */
export function interviewFacts(
  interview: MilestoneInterview | null,
  milestone: Milestone | null,
): InterviewFacts | null {
  const draft = interview?.draft;
  if (!interview || !draft || interview.accept) return null;
  const asked = milestoneInterviewQuestions(draft);
  const open = asked.filter((q) => !q.answer);
  return {
    milestoneId: interview.milestoneId,
    draftedAt: draft.draftedAt,
    epics: draft.proposal.epics.length,
    requiredOpen: open.filter((q) => q.required).length,
    answered: draft.answers.length,
    problem: milestone
      ? (milestoneInterviewProblem(milestone) ?? milestoneInterviewAcceptProblem(draft.proposal))
      : "the milestone is gone",
    optionalOpen: open
      .filter((q) => !q.required)
      .map((q) => ({ question: q.question, recommended: q.recommendation.answer })),
  };
}

/**
 * The act-or-ask rule for a waiting interview (null: its grace period runs). Ask when Autopilot is
 * off, Andy undid an earlier accept on the milestone, a required question is open, he answered
 * some questions and the redraft with them hasn't run, the draft can't be accepted, or the daily
 * cap is used.
 */
export function interviewChoice(
  facts: InterviewFacts,
  ctx: AutopilotContext & { now: Date },
): InterviewChoice | null {
  if (ctx.now.getTime() < interviewGraceEnds(facts).getTime()) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(facts.milestoneId)) return { act: false, why: "undone" };
  if (facts.requiredOpen > 0) return { act: false, why: "required_question" };
  if (facts.answered > 0) return { act: false, why: "answers_pending" };
  if (facts.epics === 0 || facts.problem) return { act: false, why: "cant_accept" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  const hours = Math.round(AUTOPILOT_DRAFT_GRACE_MS / 3_600_000);
  const taken = facts.optionalOpen.map((q) => `"${q.question}" → ${q.recommended}`);
  const reason =
    `Accepted its ${facts.epics} drafted epic${facts.epics === 1 ? "" : "s"} after ${hours} hours with no required question open` +
    (taken.length > 0 ? `, taking the recommendation on: ${taken.join("; ")}` : "") +
    ".";
  return { act: true, kind: "accept_interview", reason: clip(reason, 500) };
}

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 2)}….`);

/** A queued check delivered more than this early is retried, not acted on. */
const EARLY_SLACK_MS = 60_000;

/** The outcome of a queued check, for its log line and the queue's retry. */
export type InterviewCheckOutcome = "accepted" | "left" | "early" | "not_waiting";

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-interviews", ...fields }));
}

export class AutopilotInterviews {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "updateProject" | "getTicket">,
    private readonly store: AutopilotLog,
    private readonly milestones: Pick<MilestoneService, "list" | "update">,
    private readonly accepts: Pick<MilestoneInterviewAccepts, "accept">,
    private readonly tickets: Pick<TicketService, "cancel" | "archive">,
    private readonly queue: Pick<WatchdogQueue, "scheduleCheck"> | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /** Queues the check at the draft's grace end; logs and swallows a queue failure. */
  async schedule(projectId: string, milestoneId: string): Promise<void> {
    if (!this.queue) return;
    const at = new Date(this.now().getTime() + AUTOPILOT_DRAFT_GRACE_MS).toISOString();
    try {
      await this.queue.scheduleCheck({ kind: "autopilot_interview", projectId, milestoneId, at });
    } catch (err) {
      log("ERROR", "autopilot interview check not queued", {
        projectId,
        milestoneId,
        error: String(err),
      });
    }
  }

  /** The queued check's delivery: accepts the milestone's draft if its grace period ended. */
  async check(projectId: string, milestoneId: string): Promise<InterviewCheckOutcome> {
    const project = await this.tracker.getProject(projectId);
    const interview = project?.milestoneInterview ?? null;
    if (!project || interview?.milestoneId !== milestoneId || !interview.draft) {
      return "not_waiting";
    }
    if (interview.accept) return "not_waiting";
    const ends = interviewGraceEnds(interview.draft).getTime();
    if (this.now().getTime() + EARLY_SLACK_MS < ends) return "early";
    if (!project.autopilot || project.paused) return "left";
    const action = await this.decideOne(project, EARLY_SLACK_MS);
    return action ? "accepted" : "left";
  }

  /** Accepts the project's waiting interview when due, within `budget`. Never throws. */
  async pass(
    projectId: string,
    budget: number = AUTOPILOT_LIMITS.perPass,
  ): Promise<AutopilotAction[]> {
    try {
      if (budget <= 0) return [];
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused || !project.milestoneInterview?.draft) return [];
      const action = await this.decideOne(project, 0);
      return action ? [action] : [];
    } catch (err) {
      log("ERROR", "autopilot interview pass failed", { projectId, error: String(err) });
      return [];
    }
  }

  private async decideOne(project: Project, slackMs: number): Promise<AutopilotAction | null> {
    const projectId = project.id;
    const interview = project.milestoneInterview;
    if (!interview?.draft) return null;
    const at = this.now();
    const milestone =
      (await this.milestones.list(projectId)).find((m) => m.id === interview.milestoneId) ?? null;
    const facts = interviewFacts(interview, milestone);
    if (!facts || !milestone) return null;
    const id = this.newId();
    const draftedAt = Date.parse(facts.draftedAt);
    // Choose and take the slot in one atomic step, from the log as stored now.
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      // Once per draft: a concurrent pass that already acted on it leaves it alone.
      if (actedSince(current, milestone.id, draftedAt)) return { state: current, result: null };
      const choice = interviewChoice(facts, {
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
        now: new Date(at.getTime() + slackMs),
      });
      if (!choice?.act) return { state: current, result: null };
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: choice.kind,
        subject: {
          type: "milestone_interview",
          id: milestone.id,
          title: milestone.name.slice(0, 200),
        },
        reason: choice.reason,
        at: at.toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
      });
      return {
        state: { actions: [...current.actions, action].slice(-AUTOPILOT_LOG_MAX) },
        result: action,
      };
    });
    if (!reserved) return null;
    try {
      await this.accepts.accept(projectId, milestone.id, AUTOPILOT_ACTOR, reserved.id);
    } catch (err) {
      // Accepted part way (some tickets exist): the action stays, so Undo can take them back,
      // and the interview waits in Needs-you to resume. Otherwise the slot is given back.
      const after = await this.tracker.getProject(projectId).catch(() => null);
      const partial = after?.milestoneInterview?.accept;
      if (partial?.actionId !== reserved.id || partial.ticketIds.length === 0) {
        await this.store.update(projectId, (state) => ({
          state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
          result: null,
        }));
      }
      log("ERROR", "autopilot couldn't accept a milestone interview", {
        projectId,
        milestoneId: milestone.id,
        error: String(err),
      });
      return null;
    }
    log("INFO", "autopilot accepted a milestone interview", {
      projectId,
      milestoneId: milestone.id,
      epics: facts.epics,
    });
    return reserved;
  }

  /**
   * Undo of an accept (`Autopilot.undo` checked the owner and marked it undone): the epics and
   * stories it created are cancelled and archived, the milestone's spec and settled answers go
   * back to what they were, and the interview waits for Andy again. Refused, with nothing changed,
   * when the saved interview is another accept's, another milestone's interview is under way, an
   * accept is running, or any created ticket started building. Each step is safe to repeat.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    requireCan(actor, "undo_autopilot", projectId);
    const milestoneId = action.subject.id;
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new DomainError("invalid_reference", `project ${projectId} not found`);
    const target = undoTarget(project, action, this.now());
    const made: Ticket[] = [];
    for (const id of target.ticketIds) {
      const t = await this.tracker.getTicket(projectId, id);
      if (t) made.push(t);
    }
    // Epics don't build; their stage follows their stories (ADR-0164).
    const started = made.filter((t) => t.type !== "epic" && !UNSTARTED.includes(t.stage));
    if (started.length > 0) {
      throw new DomainError(
        "not_acceptable",
        `${started.map((t) => t.key).join(", ")} started building since the accept: cancel ${started.length === 1 ? "it" : "them"} yourself, or leave the accept`,
      );
    }
    const reason = `Undo of Autopilot's accept of the ${action.subject.title} interview`;
    // Stories before their epics: cancelling an epic first could cancel its stories as Andy's.
    const ordered = [...made].sort((a, b) => Number(a.type === "epic") - Number(b.type === "epic"));
    for (const t of ordered) {
      // Read again: an epic may have closed on its own once its last story was cancelled.
      const now = (await this.tracker.getTicket(projectId, t.id)) ?? t;
      const closed =
        now.stage === "cancelled" ? now : await this.tickets.cancel(projectId, t.id, actor, reason);
      if (!closed.archived) await this.tickets.archive(projectId, t.id, true, actor);
    }
    if (target.before) {
      await this.milestones.update(
        projectId,
        milestoneId,
        { spec: target.before.spec, settled: target.before.settled },
        actor,
        reason,
      );
    }
    // Last, and only if nothing moved since the read: the interview waits for Andy again.
    await this.tracker.updateProject(
      projectId,
      {
        milestoneInterview: target.restore,
        ...(target.fromCopy ? { autopilotInterview: null } : {}),
      },
      target.unchanged,
    );
    log("INFO", "autopilot's milestone interview accept undone", { projectId, milestoneId });
  }
}

interface UndoTarget {
  ticketIds: string[];
  before: { spec: string | null; settled: Milestone["settled"] | null } | null;
  restore: MilestoneInterview;
  fromCopy: boolean;
  unchanged: (p: Project) => boolean;
}

/** What Undo takes back: a finished accept's saved copy, or an accept that stopped part way. */
function undoTarget(project: Project, action: AutopilotAction, now: Date): UndoTarget {
  const milestoneId = action.subject.id;
  const current = project.milestoneInterview;
  const partial = current?.milestoneId === milestoneId ? current.accept : null;
  if (current && partial?.actionId === action.id) {
    if (partial.leaseUntil && Date.parse(partial.leaseUntil) > now.getTime()) {
      throw new DomainError(
        "not_acceptable",
        "the accept is still running: try again in a few minutes",
      );
    }
    return {
      ticketIds: partial.ticketIds,
      before: partial.milestoneBefore ?? null,
      restore: { ...current, accept: null },
      fromCopy: false,
      unchanged: (p) =>
        p.milestoneInterview?.accept?.actionId === action.id &&
        p.milestoneInterview.accept.ticketIds.length === partial.ticketIds.length,
    };
  }
  const copy = project.autopilotInterview;
  if (!copy || copy.interview.accept?.actionId !== action.id) {
    throw new DomainError(
      "not_acceptable",
      "this accept's saved interview is gone (a later Autopilot accept replaced it): cancel its epics yourself",
    );
  }
  if (current) {
    throw new DomainError(
      "not_acceptable",
      "another interview is under way in this project: accept it or start it over, then undo",
    );
  }
  return {
    ticketIds: copy.interview.accept.ticketIds,
    before: copy.before,
    restore: { ...copy.interview, accept: null },
    fromCopy: true,
    unchanged: (p) =>
      p.milestoneInterview === null &&
      p.autopilotInterview?.interview.accept?.actionId === action.id,
  };
}

/** Whether any action on the milestone was taken at or after its draft was handed back. */
function actedSince(state: AutopilotLogState, milestoneId: string, since: number): boolean {
  return state.actions.some((a) => a.subject.id === milestoneId && Date.parse(a.at) >= since);
}
