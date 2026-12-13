import {
  AUTOPILOT_LOG_MAX,
  AutopilotAction,
  NeedsYouReason,
  compareRanks,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  isPersonActor,
  type Run,
  type RunNeedsYouReason,
  type SystemNeedsYouReason,
  type Ticket,
  type TicketEvent,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_ASK_TEXT,
  AUTOPILOT_LIMITS,
  actionsInLastDay,
  undoneSubjects,
  type AutopilotContext,
} from "./autopilot";
import type { CatchUps } from "./catch-ups";
import { DomainError } from "./errors";
import { isHaltingTicket } from "./critical-blockers";
import { CAUSE_RULES, questionsReason } from "./needs-you-reason";
import { settleLegacyPlans } from "./legacy-plan-flags";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import { rankBetween } from "./ranks";
import { NO_PULL_REQUEST_ERROR, type RunService } from "./runs";
import type { TicketService } from "./tickets";

/**
 * Autopilot on failed agent tasks (AI-718, ADR-0258). A failed refine, plan or build whose only
 * action is "Start again" is started again once something changed after it failed: the
 * platform was deployed, or a commit landed on the project's main branch (a merged platform fix
 * does both). Once per ticket per 24 hours: a task that fails again after it waits for Andy with
 * the reason on the ticket. A build that found nothing to change (a valid result, no PR, no
 * branch) ends instead: a manual update whose done check passes moves to Done; any other goes
 * back to refine with that reason, once. Every action is in the Autopilot log with Undo.
 *
 * AI-719: a flag whose only action is moving the ticket to Done (Verifying stuck, moved there by
 * hand, post-deploy checks ended without a verdict) is moved to Done, logged with Undo; a `todo`
 * flag is a step only Andy does by hand, so it stays his. A flag with no stored reason (none can
 * be written since AI-719) is explained as open questions or cleared, unless a person set it.
 */

/** What changed after a task failed. A merged platform fix lands on main and deploys. */
export type AutopilotChange = "deploy" | "main_commit";

export const AUTOPILOT_CHANGE_TEXT: Record<AutopilotChange, string> = {
  deploy: "the platform was deployed",
  main_commit: "a commit landed on the project's main branch",
};

/** Flagged tickets one pass reads at most (ADR-0191: reads are capped before fan-out). */
export const AUTOPILOT_TASK_SCAN_MAX = 50;

const DAY_MS = 86_400_000;

/** What Autopilot does with a ticket whose flag's only action is a move to Done (AI-719). */
export type MoveChoice =
  { act: true; kind: "move_to_done"; reason: string } | { act: false; why: AutopilotAskReason };

/** Why Autopilot moved the ticket to Done, by the flag's cause; logged and commented. */
export const MOVE_REASON: Partial<Record<SystemNeedsYouReason["cause"], string>> = {
  verifying_stuck:
    "Moved to Done: its PR merged and it sat in Verifying for over 2 hours, so nothing checked it after the deploy.",
  verifying_moved_by_hand:
    "Moved to Done: it was moved to Verifying by hand, so no post-deploy check looks at it.",
  verify_cap:
    "Moved to Done: its post-deploy checks ended without a verdict, so nothing checked it.",
};

/**
 * The ticket's system flag, when its only action is a move to Done (`CAUSE_RULES`): a `todo`
 * anywhere open, the others only while the ticket is in Verifying. Null otherwise.
 */
export function moveFlag(ticket: Ticket): SystemNeedsYouReason | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  // AI-901: a halting blocker is never Autopilot's to settle.
  if (isHaltingTicket(ticket)) return null;
  if (ticket.stage === "done" || ticket.stage === "cancelled") return null;
  const r = ticket.needsYouReason;
  if (r?.kind !== "system" || CAUSE_RULES[r.cause].action.kind !== "move") return null;
  if (r.cause !== "todo" && ticket.stage !== "verifying") return null;
  return r;
}

/**
 * The act-or-ask rule for a move-to-Done flag (null: not one). Ask when Autopilot is off, Andy
 * undid an earlier action on the ticket, it is a step only he does by hand, or the daily cap is
 * used.
 */
export function moveChoice(ticket: Ticket, ctx: AutopilotContext): MoveChoice | null {
  const r = moveFlag(ticket);
  if (!r) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  const reason = MOVE_REASON[r.cause];
  if (!reason) return { act: false, why: "hand_step" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  return { act: true, kind: "move_to_done", reason };
}

/** A flag with no stored reason (ADR-0189 forbids it for the system; a person may set one). */
export function isReasonless(ticket: Ticket): boolean {
  return (
    ticket.needsAttention &&
    // AI-901: a halting fix ticket stays flagged and pinned until Andy settles it.
    !isHaltingTicket(ticket) &&
    !ticket.needsYouReason &&
    !ticket.archived &&
    ticket.stage !== "done" &&
    ticket.stage !== "cancelled"
  );
}

/**
 * Whether a person set the ticket's flag: the actor of the last write that raised it, else of
 * the ticket's creation. Unknown counts as a person's, so it is left alone.
 */
export function flaggedByPerson(events: readonly TicketEvent[]): boolean {
  const raised = events.findLast((e) => {
    const diff = e.kind === "fields_changed" ? (e.data.diff as Record<string, unknown>) : null;
    const flag = diff?.needsAttention as { to?: unknown } | undefined;
    return flag?.to === true;
  });
  const actor = raised?.actor ?? events.find((e) => e.kind === "created")?.actor;
  return actor === undefined || isPersonActor(actor);
}

/** The comment on a reasonless flag Autopilot cleared (AI-719). */
export const REASONLESS_CLEARED = {
  running:
    "Cleared a Needs-you flag that had no reason left: a task is working on the ticket now, and it flags the ticket again if it needs you.",
  idle: "Cleared a Needs-you flag that had no reason left: nothing on the ticket waits on you.",
} as const;

/** What Autopilot does with a failed task's ticket. */
export type TaskChoice =
  | { act: true; kind: "restart_task" | "end_no_change" | "send_back_no_change"; reason: string }
  | { act: false; why: AutopilotAskReason };

export interface TaskContext extends AutopilotContext {
  /** Tickets Autopilot restarted a task on in the last 24 hours. */
  restartedToday: ReadonlySet<string>;
  /** Tickets Autopilot ever sent back to refine for a build with nothing to change. */
  sentBack: ReadonlySet<string>;
  /** What changed, and when; null on a pass after a task ended (no-change builds only). */
  change: { kind: AutopilotChange; at: Date } | null;
  /** Whether refine picks the ticket up on its own (the project's auto-refine). */
  autoRefine: boolean;
}

/** A build that found nothing to change, and whether its manual update is done (null: not one). */
export interface NoChange {
  catchUpDone: boolean | null;
}

/**
 * The ticket's failed task, when restarting it is Autopilot's to do: flagged as a failed task
 * (not lost, not the platform's fault), of a step Andy's box restarts. Null otherwise.
 */
export function failedTask(ticket: Ticket): RunNeedsYouReason | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  // AI-901: a failed fix for a red default branch or a failed deploy stays Andy's.
  if (isHaltingTicket(ticket)) return null;
  if (ticket.stage === "done" || ticket.stage === "cancelled") return null;
  const r = ticket.needsYouReason;
  if (r?.kind !== "task_failed" || r.failure?.platform) return null;
  if (r.step !== "refine" && r.step !== "build") return null;
  return r;
}

/** Whether the failed build found nothing to change: a valid result, no PR and no branch. */
export function isNoChangeBuild(run: Pick<Run, "step" | "error" | "branch">): boolean {
  return run.step === "build" && run.error === NO_PULL_REQUEST_ERROR && !run.branch;
}

/**
 * The act-or-ask rule for a failed task (null: not Autopilot's item, or nothing changed since it
 * failed). Ask when Autopilot is off, Andy undid an earlier action on the ticket, it already
 * restarted it today, a no-change build was already sent back, or the daily cap is used.
 */
export function failedTaskChoice(
  ticket: Ticket,
  noChange: NoChange | null,
  ctx: TaskContext,
): TaskChoice | null {
  const r = failedTask(ticket);
  if (!r) return null;
  const change = ctx.change;
  if (!noChange && (!change || Date.parse(r.at) >= change.at.getTime())) return null;
  if (noChange && noChange.catchUpDone !== true && !ctx.autoRefine) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  if (noChange) {
    if (noChange.catchUpDone !== true && (ctx.sentBack.has(ticket.id) || ticket.sentBackReason)) {
      return { act: false, why: "sent_back_once" };
    }
  } else if (ctx.restartedToday.has(ticket.id)) {
    return { act: false, why: "restarted_once" };
  }
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  if (noChange?.catchUpDone === true) {
    return {
      act: true,
      kind: "end_no_change",
      reason:
        "Its build found nothing to change, and the repo already passes the manual update's done check.",
    };
  }
  if (noChange) {
    return {
      act: true,
      kind: "send_back_no_change",
      reason:
        "Its build found nothing to change, so refine re-reads it: narrow it, correct it, or say it is already done.",
    };
  }
  return {
    act: true,
    kind: "restart_task",
    reason: `Started the ${r.step} task again: ${AUTOPILOT_CHANGE_TEXT[change?.kind ?? "main_commit"]} after it failed.`,
  };
}

/** Refine's `sentBackReason` for a build with nothing to change (≤ 300 characters). */
export const NO_CHANGE_SENT_BACK =
  "Its build found nothing to change: say what should change, narrow or correct the criteria, or say it is already done.";

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-tasks", ...fields }));
}

const restoredStage = (s: Ticket["stage"]): "backlog" | "ready" | "in_progress" | null =>
  s === "backlog" || s === "ready" || s === "in_progress" ? s : null;

export class AutopilotTasks {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      | "getProject"
      | "getTicket"
      | "listTickets"
      | "updateTicket"
      | "addComment"
      | "listEvents"
      | "listQuestions"
    >,
    private readonly store: AutopilotLog,
    private readonly runs: Pick<
      RunService,
      "start" | "get" | "activeForTicket" | "cancelForTicket"
    >,
    private readonly tickets: Pick<TicketService, "move">,
    private readonly catchUps: Pick<CatchUps, "doneFor"> | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /** AI-720: the draft pass (`AutopilotDrafts.pass`) each pass ends with; set where both are built. */
  private afterPass: ((projectId: string, budget: number) => Promise<AutopilotAction[]>) | null =
    null;

  onPass(pass: (projectId: string, budget: number) => Promise<AutopilotAction[]>): void {
    this.afterPass = pass;
  }

  /**
   * After a change (a deploy, a commit on main): restarts the project's failed tasks that failed
   * before it, and ends no-change builds. With `change` null (a task ended): no-change builds
   * only, and a restarted task that failed again is told why it waits for Andy. At most
   * `perPass` actions. Never throws: the caller's event must not fail on it.
   */
  async pass(
    projectId: string,
    change: AutopilotChange | null,
    /** When the change happened (a deploy's finish); default now, when the event arrives. */
    changedAt?: Date,
  ): Promise<AutopilotAction[]> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused) return [];
      const all = await this.tracker.listTickets(projectId, { needsAttention: true });
      await this.settleReasonless(projectId, all);
      await settleLegacyPlans(this.tracker, projectId, all);
      const at = this.now();
      if (!change) await this.noteFailedAgain(projectId, at);
      const flagged = all.filter((t) => failedTask(t) !== null).slice(0, AUTOPILOT_TASK_SCAN_MAX);
      const taken: AutopilotAction[] = [];
      for (const ticket of flagged) {
        if (taken.length >= AUTOPILOT_LIMITS.perPass) break;
        const ctx = {
          change: change ? { kind: change, at: changedAt ?? at } : null,
          autoRefine: project.autoRefine,
        };
        const action = await this.actOn(projectId, ticket, ctx);
        if (action) taken.push(action);
      }
      const moves = all.filter((t) => moveFlag(t) !== null).slice(0, AUTOPILOT_TASK_SCAN_MAX);
      for (const ticket of moves) {
        if (taken.length >= AUTOPILOT_LIMITS.perPass) break;
        const action = await this.moveOn(projectId, ticket);
        if (action) taken.push(action);
      }
      // AI-720: drafts whose grace period ended, within what is left of this pass's cap.
      const left = AUTOPILOT_LIMITS.perPass - taken.length;
      if (this.afterPass && left > 0) taken.push(...(await this.afterPass(projectId, left)));
      return taken;
    } catch (err) {
      log("ERROR", "autopilot task pass failed", { projectId, change, error: String(err) });
      return [];
    }
  }

  /** Moves a move-to-Done flag's ticket to Done (AI-719); null when it is left for Andy. */
  private async moveOn(projectId: string, ticket: Ticket): Promise<AutopilotAction | null> {
    const flag = moveFlag(ticket);
    if (!flag) return null;
    const flaggedAt = Date.parse(flag.at);
    const at = this.now();
    const id = this.newId();
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      // Once per flag: a concurrent pass that already acted on it leaves it alone.
      if (actedSince(current, ticket.id, flaggedAt)) return { state: current, result: null };
      const choice = moveChoice(ticket, {
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
      });
      if (!choice?.act) return { state: current, result: null };
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: choice.kind,
        subject: {
          type: "ticket",
          id: ticket.id,
          title: `${ticket.key}: ${ticket.title}`.slice(0, 200),
        },
        reason: choice.reason,
        at: at.toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
        restore: {
          stage: "verifying",
          needsYouReason: flag,
          sentBackReason: ticket.sentBackReason,
        },
      });
      return {
        state: { actions: [...current.actions, action].slice(-AUTOPILOT_LOG_MAX) },
        result: action,
      };
    });
    if (!reserved) return null;
    try {
      // A plain Verifying → Done move (no force): the ticket must still be in Verifying.
      await this.tickets.move(projectId, ticket.id, "done", AUTOPILOT_ACTOR, {
        reason: reserved.reason,
      });
    } catch (err) {
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
        result: null,
      }));
      log("ERROR", "autopilot couldn't move a ticket to Done", {
        projectId,
        ticket: ticket.key,
        error: String(err),
      });
      return null;
    }
    await this.after(projectId, ticket, reserved);
    log("INFO", "autopilot moved a ticket to Done", { projectId, ticket: ticket.key });
    return reserved;
  }

  /**
   * Flags with no stored reason (AI-719): open questions become the reason; any other flag the
   * system or an agent left is cleared with a comment saying why. A person's own flag stays.
   * Capped reads (ADR-0191); one ticket's failure doesn't stop the rest.
   */
  private async settleReasonless(projectId: string, flagged: readonly Ticket[]): Promise<void> {
    for (const ticket of flagged.filter(isReasonless).slice(0, AUTOPILOT_TASK_SCAN_MAX)) {
      try {
        if (flaggedByPerson(await this.tracker.listEvents(projectId, ticket.id))) continue;
        const running = (await this.runs.activeForTicket(projectId, ticket.id)).length > 0;
        const open = running
          ? 0
          : (await this.tracker.listQuestions({ ticketId: ticket.id, status: "open" })).length;
        if (open > 0) {
          await this.tracker.updateTicket(
            projectId,
            ticket.id,
            {
              fields: { needsAttention: true, needsYouReason: questionsReason(this.now()) },
              ifUpdatedAt: ticket.updatedAt,
            },
            "system",
          );
          continue;
        }
        await this.tracker.updateTicket(
          projectId,
          ticket.id,
          {
            fields: { needsAttention: false, needsYouReason: null },
            ifUpdatedAt: ticket.updatedAt,
          },
          "system",
        );
        await this.tracker.addComment(
          projectId,
          ticket.id,
          REASONLESS_CLEARED[running ? "running" : "idle"],
          "system",
        );
        log("INFO", "reasonless Needs-you flag cleared", { projectId, ticket: ticket.key });
      } catch (err) {
        log("ERROR", "reasonless Needs-you flag not settled", {
          projectId,
          ticket: ticket.key,
          error: String(err),
        });
      }
    }
  }

  /** Whether the ticket's failed build found nothing to change; null when it isn't one. */
  private async noChangeOf(projectId: string, ticket: Ticket): Promise<NoChange | null> {
    const r = failedTask(ticket);
    if (r?.step !== "build" || r.reason !== NO_PULL_REQUEST_ERROR) return null;
    const run = await this.runs.get(projectId, r.runId).catch(() => null);
    if (!run || !isNoChangeBuild(run)) return null;
    const catchUpDone = this.catchUps
      ? await this.catchUps.doneFor(projectId, ticket.id).catch(() => null)
      : null;
    return { catchUpDone };
  }

  private async actOn(
    projectId: string,
    ticket: Ticket,
    base: Pick<TaskContext, "change" | "autoRefine">,
  ): Promise<AutopilotAction | null> {
    const noChange = await this.noChangeOf(projectId, ticket);
    const reason = ticket.needsYouReason;
    const failed = failedTask(ticket);
    const step = failed?.step;
    const stage = restoredStage(ticket.stage);
    if (!failed || !step || !stage) return null;
    const failedAt = Date.parse(failed.at);
    const at = this.now();
    const id = this.newId();
    // Choose and take the slot in one atomic step, from the log as stored now.
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      // Once per failure: a concurrent pass that already acted on this flag leaves it alone.
      if (actedSince(current, ticket.id, failedAt)) return { state: current, result: null };
      const choice = failedTaskChoice(ticket, noChange, {
        ...base,
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
        restartedToday: restartedSince(current, at.getTime() - DAY_MS),
        sentBack: sentBackTickets(current),
      });
      if (!choice?.act) return { state: current, result: null };
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: choice.kind,
        subject: {
          type: "ticket",
          id: ticket.id,
          title: `${ticket.key}: ${ticket.title}`.slice(0, 200),
        },
        reason: choice.reason,
        at: at.toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
        restore: { stage, needsYouReason: reason, sentBackReason: ticket.sentBackReason },
      });
      return {
        state: { actions: [...current.actions, action].slice(-AUTOPILOT_LOG_MAX) },
        result: action,
      };
    });
    if (!reserved) return null;
    let done: AutopilotAction;
    try {
      done = await this.perform(projectId, ticket, step, reserved);
    } catch (err) {
      // Not done (a cap refused the start, the ticket moved meanwhile): give the slot back; the
      // ticket still waits in Needs-you as before.
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
        result: null,
      }));
      log("ERROR", "autopilot couldn't act on a failed task", {
        projectId,
        ticket: ticket.key,
        kind: reserved.kind,
        error: String(err),
      });
      return null;
    }
    // Done: the action stays logged whatever happens next, so it can be undone.
    await this.after(projectId, ticket, done);
    log("INFO", "autopilot acted on a failed task", {
      projectId,
      ticket: ticket.key,
      kind: done.kind,
      runId: done.runId,
    });
    return done;
  }

  /** The follow-ups once the action happened: its task logged, the flag cleared, the comment. */
  private async after(projectId: string, ticket: Ticket, action: AutopilotAction): Promise<void> {
    const failed = (what: string) => (err: unknown) =>
      log("ERROR", `autopilot follow-up failed: ${what}`, {
        projectId,
        actionId: action.id,
        error: String(err),
      });
    if (action.runId) await this.replace(projectId, action).catch(failed("task logged"));
    if (action.kind === "end_no_change") {
      await this.tracker
        .updateTicket(
          projectId,
          ticket.id,
          { fields: { needsAttention: false, needsYouReason: null } },
          AUTOPILOT_ACTOR,
        )
        .catch(failed("flag cleared"));
    }
    await this.tracker
      .addComment(
        projectId,
        ticket.id,
        `Autopilot: ${action.reason} Undo it in Settings → Automation.`,
        AUTOPILOT_ACTOR,
      )
      .catch(failed("comment"));
  }

  /** The action itself; throws when it didn't happen (the caller gives the slot back). */
  private async perform(
    projectId: string,
    ticket: Ticket,
    step: RunNeedsYouReason["step"],
    action: AutopilotAction,
  ): Promise<AutopilotAction> {
    if (action.kind === "restart_task") {
      requireCan(AUTOPILOT_ACTOR, "start_run", projectId);
      // An automatic start: the per-ticket run caps, the dials and the spend caps all hold.
      const run = await this.runs.start(projectId, ticket.id, step);
      return { ...action, runId: run.id };
    }
    if (action.kind === "end_no_change") {
      requireCan(AUTOPILOT_ACTOR, "force_move", projectId);
      await this.tickets.move(projectId, ticket.id, "done", AUTOPILOT_ACTOR, {
        force: true,
        reason: action.reason,
      });
      return action;
    }
    const ranks = (await this.tracker.listTickets(projectId, { upNext: true }))
      .flatMap((t) => t.upNextRank ?? [])
      .sort(compareRanks);
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          upNextRank: rankBetween(ranks.at(-1) ?? null, null),
          upNextAt: this.now().toISOString(),
          sentBackReason: NO_CHANGE_SENT_BACK,
          needsAttention: false,
          needsYouReason: null,
        },
        stage: { to: "backlog", forced: false, reason: "Its build found nothing to change" },
        ifUpdatedAt: ticket.updatedAt,
      },
      AUTOPILOT_ACTOR,
    );
    return action;
  }

  /**
   * A restarted task that failed again (its ticket flagged after the restart): the ticket is told
   * once why it waits for Andy. The mark is taken first, so two passes never both comment.
   */
  private async noteFailedAgain(projectId: string, at: Date): Promise<void> {
    const since = at.getTime() - DAY_MS;
    const state = await this.store.get(projectId);
    const open = (state?.actions ?? []).filter(
      (a) =>
        a.kind === "restart_task" && !a.undoneAt && !a.failedAgainAt && Date.parse(a.at) > since,
    );
    for (const action of open) {
      const ticket = await this.tracker.getTicket(projectId, action.subject.id);
      const r = ticket ? failedTask(ticket) : null;
      if (!ticket || !r || Date.parse(r.at) <= Date.parse(action.at)) continue;
      const marked = await this.store.update(projectId, (s) => {
        const actions = s?.actions ?? [];
        const mine = actions.find((a) => a.id === action.id);
        if (!mine || mine.failedAgainAt) return { state: { actions }, result: false };
        const next = { ...mine, failedAgainAt: at.toISOString() };
        return {
          state: { actions: actions.map((a) => (a.id === mine.id ? next : a)) },
          result: true,
        };
      });
      if (!marked) continue;
      await this.tracker.addComment(
        projectId,
        ticket.id,
        `Needs you: ${AUTOPILOT_ASK_TEXT.restarted_once}`,
        AUTOPILOT_ACTOR,
      );
    }
  }

  private async replace(projectId: string, action: AutopilotAction): Promise<void> {
    await this.store.update(projectId, (state) => ({
      state: {
        actions: (state?.actions ?? []).map((a) => (a.id === action.id ? action : a)),
      },
      result: null,
    }));
  }

  /**
   * Undo of a ticket action (`Autopilot.undo` checked the owner and marked it undone): a restart
   * cancels its task while it runs (refused once it ended: its result is on the ticket); a move
   * goes back (refused when the ticket moved on since). The ticket's stage and its Needs-you
   * reason are put back, so it waits for Andy as before.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    const ticket = await this.tracker.getTicket(projectId, action.subject.id);
    if (!ticket)
      throw new DomainError("invalid_reference", `ticket ${action.subject.id} not found`);
    const restore = action.restore;
    if (action.kind === "restart_task") {
      const active = await this.runs.activeForTicket(projectId, ticket.id);
      const running = action.runId ? active.some((r) => r.id === action.runId) : active.length > 0;
      if (!running) {
        throw new DomainError(
          "not_acceptable",
          "the restarted task already ended: its result is on the ticket",
        );
      }
      await this.runs.cancelForTicket(projectId, ticket.id);
    } else if (
      (action.kind === "end_no_change" || action.kind === "move_to_done") &&
      ticket.stage !== "done"
    ) {
      throw new DomainError("not_acceptable", `${ticket.key} moved since Autopilot ended it`);
    } else if (action.kind === "send_back_no_change") {
      if (ticket.stage !== "backlog") {
        throw new DomainError(
          "not_acceptable",
          `${ticket.key} left Up next since: refine moved it on`,
        );
      }
      // Refine may have started on it meanwhile.
      await this.runs.cancelForTicket(projectId, ticket.id);
    }
    if (restore && ticket.stage !== restore.stage) {
      await this.tickets.move(projectId, ticket.id, restore.stage, actor, {
        force: true,
        reason: "Undo of an Autopilot action",
      });
    }
    const reason = NeedsYouReason.safeParse(restore?.needsYouReason);
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: reason.success ? reason.data : null,
          sentBackReason: restore?.sentBackReason ?? null,
          ...(action.kind === "send_back_no_change" ? { upNextRank: null, upNextAt: null } : {}),
        },
      },
      actor,
    );
  }
}

/** Tickets with a restart after `since` (undone ones too: that slot was spent). */
function restartedSince(state: AutopilotLogState, since: number): Set<string> {
  return new Set(
    state.actions
      .filter((a) => a.kind === "restart_task" && Date.parse(a.at) > since)
      .map((a) => a.subject.id),
  );
}

/** Whether any action on the ticket was taken at or after its current failure (`failedAt`). */
function actedSince(state: AutopilotLogState, ticketId: string, failedAt: number): boolean {
  return state.actions.some((a) => a.subject.id === ticketId && Date.parse(a.at) >= failedAt);
}

/** Tickets Autopilot ever sent back to refine for a build with nothing to change. */
function sentBackTickets(state: AutopilotLogState): Set<string> {
  return new Set(
    state.actions.filter((a) => a.kind === "send_back_no_change").map((a) => a.subject.id),
  );
}
