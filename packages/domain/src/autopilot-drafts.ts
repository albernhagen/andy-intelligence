import {
  AutopilotAction,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type BreakdownQuestion,
  type EpicBreakdown,
  type EpicBreakdownStore,
  type EventActor,
  type Question,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionsInLastDay,
  undoneSubjects,
  type AutopilotContext,
  withAction,
} from "./autopilot";
import type { EpicBreakdownService } from "./epic-breakdown";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";

/**
 * Autopilot on drafts that wait for Andy (AI-720, ADR-0268). An epic breakdown that has waited
 * the grace period with no open required question is approved as `autopilot`: the draft already
 * uses each optional question's recommendation, so approving takes them, and approval withdraws
 * those questions as Andy's own approval does. A required question, or further epics the draft
 * proposes (a split), leaves it to Andy, as does a question proposing to close, replace or
 * duplicate existing tickets (AI-817: that changes the plan, even as an optional question).
 * Logged with Undo, which cancels the created tickets and puts the draft back
 * (`EpicBreakdownService.reopenApproved`).
 *
 * Project plans and briefs are never Autopilot's here: it holds only `decide_breakdown`, never
 * `decide_plan`, `submit_brief` or `change_milestones`.
 *
 * Triggered by a queued check at the end of each new draft's grace period, and on every
 * Autopilot pass (a deploy, a commit on main, a task ending) for drafts that waited longer.
 */

/** How long a draft waits for Andy before Autopilot decides it: his window to look first. */
export const AUTOPILOT_DRAFT_GRACE_MS = 6 * 60 * 60 * 1000;

/** A queued check delivered more than this early is retried, not acted on. */
const EARLY_SLACK_MS = 60_000;

/** What Autopilot does with a waiting epic breakdown. */
export type BreakdownChoice =
  | { act: true; kind: "approve_breakdown"; reason: string }
  | { act: false; why: AutopilotAskReason };

/** The draft's questions by state: open required ones, open optional ones (their lines). */
export interface DraftQuestionState {
  requiredOpen: number;
  optionalOpen: { question: string; recommended: string }[];
}

/** When the draft's grace period ends. */
export function graceEnds(breakdown: Pick<EpicBreakdown, "proposedAt">): Date {
  return new Date(Date.parse(breakdown.proposedAt) + AUTOPILOT_DRAFT_GRACE_MS);
}

/**
 * The act-or-ask rule for a waiting epic breakdown (null: not waiting, or its grace period runs).
 * Ask when Autopilot is off, Andy undid an earlier approval on the epic, a required question is
 * open, the draft proposes split epics, or the daily cap is used. A draft whose questions propose
 * closing, replacing or duplicating existing tickets is Andy's from the start, grace or not
 * (AI-817), so "Why you" says so at once.
 */
export function breakdownChoice(
  breakdown: EpicBreakdown,
  questions: DraftQuestionState,
  ctx: AutopilotContext & { now: Date },
): BreakdownChoice | null {
  if (breakdown.status !== "proposed") return null;
  if (proposesReplacingTickets(breakdown.proposal.questions)) {
    return { act: false, why: "replaces_tickets" };
  }
  if (ctx.now.getTime() < graceEnds(breakdown).getTime()) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(breakdown.epicId)) return { act: false, why: "undone" };
  if (questions.requiredOpen > 0) return { act: false, why: "required_question" };
  if ((breakdown.proposal.split?.length ?? 0) > 0) return { act: false, why: "adds_epics" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  const hours = Math.round(AUTOPILOT_DRAFT_GRACE_MS / 3_600_000);
  const tickets = breakdown.proposal.tickets.length;
  const taken = questions.optionalOpen.map((q) => `"${q.question}" → ${q.recommended}`);
  const reason =
    `Approved its ${tickets} drafted ticket${tickets === 1 ? "" : "s"} after ${hours} hours with no required question open` +
    (taken.length > 0 ? `, taking the recommendation on: ${taken.join("; ")}` : "") +
    ".";
  return { act: true, kind: "approve_breakdown", reason: clip(reason, 500) };
}

/** Closing, replacing or duplicating something (any tense): a change to the plan (AI-817). */
const REPLACING =
  /\b(clos(e|ed|es|ing)|replac(e|ed|es|ing|ement)|duplicat\w*|supersed\w*|cancel\w*)\b/i;
/** What that something is: a ticket key, or existing tickets, epics or stories. */
const EXISTING_WORK = /\b([A-Z][A-Z0-9]{1,9}-\d+|tickets?|epics?|stor(y|ies))\b/i;

/**
 * Whether a draft's questions propose closing, replacing or duplicating existing tickets (AI-817):
 * a question whose line and option labels, read together, name such a change and existing work.
 */
export function proposesReplacingTickets(
  questions: readonly Pick<BreakdownQuestion, "question" | "options">[],
): boolean {
  return questions.some((q) => {
    const text = [q.question, ...q.options.map((o) => o.label)].join("\n");
    return REPLACING.test(text) && EXISTING_WORK.test(text);
  });
}

const clip = (s: string, max: number) => (s.length <= max ? s : `${s.slice(0, max - 2)}….`);

/** Drafts one pass reads at most (ADR-0191: reads are capped before fan-out). */
export const AUTOPILOT_DRAFT_SCAN_MAX = 20;

/** The outcome of a queued check, for its log line and the queue's retry. */
export type DraftCheckOutcome = "approved" | "left" | "early" | "not_waiting";

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-drafts", ...fields }));
}

export class AutopilotDrafts {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "getTicket" | "getQuestion" | "addComment"
    >,
    private readonly store: AutopilotLog,
    private readonly breakdowns: Pick<EpicBreakdownStore, "get" | "listWaiting">,
    private readonly service: Pick<EpicBreakdownService, "decide" | "reopenApproved">,
    private readonly queue: Pick<WatchdogQueue, "scheduleCheck"> | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /** Queues the check at the draft's grace end; logs and swallows a queue failure. */
  async schedule(projectId: string, epicId: string): Promise<void> {
    if (!this.queue) return;
    const at = new Date(this.now().getTime() + AUTOPILOT_DRAFT_GRACE_MS).toISOString();
    try {
      await this.queue.scheduleCheck({ kind: "autopilot_draft", projectId, epicId, at });
    } catch (err) {
      log("ERROR", "autopilot draft check not queued", { projectId, epicId, error: String(err) });
    }
  }

  /** The queued check's delivery: decides the epic's draft if its grace period ended. */
  async check(projectId: string, epicId: string): Promise<DraftCheckOutcome> {
    const breakdown = await this.breakdowns.get(projectId, epicId);
    if (breakdown?.status !== "proposed") return "not_waiting";
    if (this.now().getTime() + EARLY_SLACK_MS < graceEnds(breakdown).getTime()) return "early";
    const project = await this.tracker.getProject(projectId);
    if (!project?.autopilot || project.paused) return "left";
    const action = await this.decideOne(projectId, breakdown, EARLY_SLACK_MS);
    return action ? "approved" : "left";
  }

  /**
   * Decides the project's waiting drafts whose grace period ended, at most `budget` (the rest of
   * the calling pass's `perPass`). Never throws: the event that called it must not fail on it.
   */
  async pass(
    projectId: string,
    budget: number = AUTOPILOT_LIMITS.perPass,
  ): Promise<AutopilotAction[]> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused) return [];
      const waiting = (await this.breakdowns.listWaiting(projectId))
        .filter((b) => b.status === "proposed")
        .slice(0, AUTOPILOT_DRAFT_SCAN_MAX);
      const taken: AutopilotAction[] = [];
      for (const breakdown of waiting) {
        if (taken.length >= Math.min(budget, AUTOPILOT_LIMITS.perPass)) break;
        const action = await this.decideOne(projectId, breakdown, 0);
        if (action) taken.push(action);
      }
      return taken;
    } catch (err) {
      log("ERROR", "autopilot draft pass failed", { projectId, error: String(err) });
      return [];
    }
  }

  /** The draft's open questions, required and optional, from their stored state. */
  private async questionState(breakdown: EpicBreakdown): Promise<DraftQuestionState> {
    const state: DraftQuestionState = { requiredOpen: 0, optionalOpen: [] };
    for (const [i, id] of breakdown.questionIds.entries()) {
      const stored: Question | null = await this.tracker.getQuestion(id);
      if (stored?.status !== "open") continue;
      const drafted = breakdown.proposal.questions[i];
      // A question the draft can't name is treated as required: never decided for Andy.
      if (!drafted || drafted.required) state.requiredOpen += 1;
      else {
        state.optionalOpen.push({
          question: drafted.question,
          recommended: drafted.recommendation.answer,
        });
      }
    }
    return state;
  }

  private async decideOne(
    projectId: string,
    breakdown: EpicBreakdown,
    slackMs: number,
  ): Promise<AutopilotAction | null> {
    const at = this.now();
    if (at.getTime() + slackMs < graceEnds(breakdown).getTime()) return null;
    const epic = await this.tracker.getTicket(projectId, breakdown.epicId);
    if (!epic || epic.archived) return null;
    const questions = await this.questionState(breakdown);
    const id = this.newId();
    const proposedAt = Date.parse(breakdown.proposedAt);
    // Choose and take the slot in one atomic step, from the log as stored now.
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      // Once per draft: a concurrent pass that already acted on it leaves it alone.
      if (actedSince(current, epic.id, proposedAt)) return { state: current, result: null };
      const choice = breakdownChoice(breakdown, questions, {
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
          type: "epic_breakdown",
          id: epic.id,
          title: `${epic.key}: ${epic.title}`.slice(0, 200),
        },
        reason: choice.reason,
        at: at.toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
      });
      return {
        state: { actions: withAction(current.actions, action) },
        result: action,
      };
    });
    if (!reserved) return null;
    try {
      requireCan(AUTOPILOT_ACTOR, "decide_breakdown", projectId);
      // The draft's stored choice sends the tickets on (AI-639); split epics never reach here.
      // Inline (AI-894): this check already runs in a queued call, and its Undo needs the tickets.
      await this.service.decide(projectId, epic.id, { decision: "approved" }, AUTOPILOT_ACTOR, {
        inline: true,
      });
    } catch (err) {
      // Approved part way (some tickets exist): the action stays, so Undo can take them back,
      // and the draft waits in Needs-you to resume. Otherwise the slot is given back.
      const after = await this.breakdowns.get(projectId, epic.id).catch(() => null);
      if (after?.status !== "approving" || after.decidedBy !== AUTOPILOT_ACTOR) {
        await this.store.update(projectId, (state) => ({
          state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
          result: null,
        }));
      }
      log("ERROR", "autopilot couldn't approve an epic breakdown", {
        projectId,
        epic: epic.key,
        error: String(err),
      });
      return null;
    }
    await this.tracker
      .addComment(
        projectId,
        epic.id,
        `Autopilot: ${reserved.reason} Undo it in Settings → Automation.`,
        AUTOPILOT_ACTOR,
      )
      .catch((err: unknown) =>
        log("ERROR", "autopilot follow-up failed: comment", {
          projectId,
          actionId: reserved.id,
          error: String(err),
        }),
      );
    log("INFO", "autopilot approved an epic breakdown", { projectId, epic: epic.key });
    return reserved;
  }

  /** Undo of an approval (`Autopilot.undo` checked the owner and marked it undone). */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    await this.service.reopenApproved(projectId, action.subject.id, actor);
  }
}

/** Whether any action on the epic was taken at or after its draft was proposed. */
function actedSince(state: AutopilotLogState, epicId: string, since: number): boolean {
  return state.actions.some((a) => a.subject.id === epicId && Date.parse(a.at) >= since);
}
