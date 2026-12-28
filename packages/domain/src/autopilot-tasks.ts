import {
  AutopilotAction,
  NeedsYouReason,
  compareRanks,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  isPersonActor,
  type QuotaStatus,
  type RunNeedsYouReason,
  type Ticket,
  type TicketEvent,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_ASK_TEXT,
  AUTOPILOT_LIMITS,
  actionComment,
  actedSince,
  actionsInLastDay,
  askedContext,
  askedField,
  undoneSubjects,
  type DoAllOutcome,
  withAction,
} from "./autopilot";
import { evalFixedTickets } from "./autopilot-eval-fix";
import { moveChoice, moveFlag } from "./autopilot-moves";
import { alreadyPresentReason } from "./already-present";
import type { CatchUps } from "./catch-ups";
import { DomainError } from "./errors";
import { isHaltingTicket } from "./critical-blockers";
import { questionsReason } from "./needs-you-reason";
import { nextQuotaReset, quotaResetSince } from "./quota";
import { settleLegacyPlans } from "./legacy-plan-flags";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import { rankBetween } from "./ranks";
import { NO_PULL_REQUEST_ERROR, type RunService } from "./runs";
import type { TicketService } from "./tickets";
import {
  type AutopilotChange,
  type FailedRun,
  NO_CHANGE_SENT_BACK,
  TIMEOUT_SENT_BACK,
  type TaskContext,
  failedTask,
  failedTaskChoice,
  isNoChangeBuild,
  isTimedOutTwice,
} from "./autopilot-task-choice";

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
 *
 * AI-869 (ADR-0326): a task that failed on the usage limit (`quota`) is started again once the
 * quota reading shows the limit reset, not after a deploy; once per ticket per 24 hours. A build
 * that timed out on both attempts goes back to Up next once, asking refine to narrow or split it.
 */

/** Flagged tickets one pass reads at most (ADR-0191: reads are capped before fan-out). */
export const AUTOPILOT_TASK_SCAN_MAX = 50;

const DAY_MS = 86_400_000;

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
      | "getLatestPullRequest"
    >,
    private readonly store: AutopilotLog,
    private readonly runs: Pick<
      RunService,
      "start" | "get" | "activeForTicket" | "cancelForTicket"
    >,
    private readonly tickets: Pick<TicketService, "move">,
    private readonly catchUps: Pick<CatchUps, "doneFor" | "isManualUpdate"> | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /** AI-720: the draft pass (`AutopilotDrafts.pass`) each pass ends with; set where both are built. */
  private afterPass: ((projectId: string, budget: number) => Promise<AutopilotAction[]>) | null =
    null;

  onPass(pass: (projectId: string, budget: number) => Promise<AutopilotAction[]>): void {
    this.afterPass = pass;
  }

  /** AI-869: the Claude subscription's quota now, and the queue that wakes a pass at its reset. */
  private quota: {
    status: () => Promise<QuotaStatus>;
    queue: Pick<WatchdogQueue, "scheduleCheck"> | null;
  } | null = null;

  watchQuota(
    status: () => Promise<QuotaStatus>,
    queue: Pick<WatchdogQueue, "scheduleCheck"> | null,
  ): void {
    this.quota = { status, queue };
  }

  /**
   * The quota now, read once a pass and only when a flagged ticket failed on it; with a reset
   * still ahead, a pass is queued just after it, so the restart comes even when nothing else
   * wakes the project. Null: no quota source, or the read failed (the ticket keeps waiting).
   */
  private async quotaNow(projectId: string, flagged: readonly Ticket[], at: Date) {
    if (!this.quota || !flagged.some((t) => failedTask(t)?.failure?.cause === "quota")) return null;
    try {
      const status = await this.quota.status();
      const next = nextQuotaReset(status, at);
      if (next && this.quota.queue) {
        const due = new Date(next.getTime() + 60_000).toISOString();
        await this.quota.queue
          .scheduleCheck({ kind: "autopilot_retry", projectId, at: due })
          .catch((err: unknown) =>
            log("ERROR", "autopilot quota check not queued", { projectId, error: String(err) }),
          );
      }
      return status;
    } catch (err) {
      log("ERROR", "autopilot couldn't read the quota", { projectId, error: String(err) });
      return null;
    }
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
      const quota = await this.quotaNow(projectId, flagged, at);
      const taken: AutopilotAction[] = [];
      for (const ticket of flagged) {
        if (taken.length >= AUTOPILOT_LIMITS.perPass) break;
        const ctx = {
          change: change ? { kind: change, at: changedAt ?? at } : null,
          autoRefine: project.autoRefine,
          quotaReset: (failedAt: Date) => (quota ? quotaResetSince(quota, failedAt, at) : false),
        };
        const action = await this.actOn(projectId, ticket, ctx);
        if (action) taken.push(action);
      }
      const moves = all.filter((t) => moveFlag(t) !== null).slice(0, AUTOPILOT_TASK_SCAN_MAX);
      for (const ticket of moves) {
        if (taken.length >= AUTOPILOT_LIMITS.perPass) break;
        const result = await this.moveOn(projectId, ticket, null);
        if (result.outcome === "done") taken.push(result.action);
      }
      // AI-720: drafts whose grace period ended, within what is left of this pass's cap.
      // AI-1015: called with nothing left too, for the rules with their own caps.
      const left = Math.max(0, AUTOPILOT_LIMITS.perPass - taken.length);
      if (this.afterPass) taken.push(...(await this.afterPass(projectId, left)));
      return taken;
    } catch (err) {
      log("ERROR", "autopilot task pass failed", { projectId, change, error: String(err) });
      return [];
    }
  }

  /**
   * Andy's Do all on one move-to-Done flag (AI-925): moved by the same rule, as Autopilot, logged
   * as asked by him with its Undo. Never throws.
   */
  async moveNow(projectId: string, ticketId: string, asked: EventActor): Promise<DoAllOutcome> {
    try {
      const ticket = await this.tracker.getTicket(projectId, ticketId);
      if (!ticket) return { outcome: "failed", error: `ticket ${ticketId} not found` };
      return await this.moveOn(projectId, ticket, asked);
    } catch (err) {
      return { outcome: "failed", error: String(err) };
    }
  }

  /** Moves a move-to-Done flag's ticket to Done (AI-719), or says why it is left for Andy. */
  private async moveOn(
    projectId: string,
    ticket: Ticket,
    asked: EventActor | null,
  ): Promise<DoAllOutcome> {
    const flag = moveFlag(ticket);
    if (!flag) return { outcome: "skipped", why: "acted_already" };
    if (flag.cause === "review_no_pr" && (await this.clearedForOpenPr(projectId, ticket))) {
      return { outcome: "skipped", why: "has_open_pr" };
    }
    const flaggedAt = Date.parse(flag.at);
    const at = this.now();
    const id = this.newId();
    const reserved = await this.store.update<AutopilotAction | AutopilotAskReason>(
      projectId,
      (state) => {
        const current = state ?? { actions: [] };
        // Once per flag: a concurrent pass that already acted on it leaves it alone.
        if (actedSince(current, ticket.id, flaggedAt, asked !== null)) {
          return { state: current, result: "acted_already" };
        }
        const choice = moveChoice(
          ticket,
          asked
            ? askedContext()
            : {
                enabled: true,
                undone: undoneSubjects(current),
                lastDay: actionsInLastDay(current, at),
              },
        );
        if (!choice) return { state: current, result: "acted_already" };
        if (!choice.act) return { state: current, result: choice.why };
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
            // Where the flag was settled from: Verifying, or Ready for review (AI-1012).
            stage: ticket.stage === "ready_for_review" ? "ready_for_review" : "verifying",
            needsYouReason: flag,
            sentBackReason: ticket.sentBackReason,
          },
          ...askedField(asked),
        });
        return {
          state: { actions: withAction(current.actions, action) },
          result: action,
        };
      },
    );
    if (typeof reserved === "string") return { outcome: "skipped", why: reserved };
    try {
      // A plain Verifying (or no-PR Ready for review, AI-1012) → Done move, never forced.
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
      return { outcome: "failed", error: String(err) };
    }
    await this.after(projectId, ticket, reserved);
    log("INFO", "autopilot moved a ticket to Done", {
      projectId,
      ticket: ticket.key,
      askedBy: asked,
    });
    return { outcome: "done", action: reserved };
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

  /** What the ticket's failed build was: one with nothing to change, or one that timed out twice. */
  private async failedRunOf(projectId: string, ticket: Ticket): Promise<FailedRun> {
    const r = failedTask(ticket);
    const none = { noChange: null, timedOutTwice: false };
    const timeout = r?.failure?.cause === "timeout";
    if (r?.step !== "build" || (r.reason !== NO_PULL_REQUEST_ERROR && !timeout)) return none;
    const run = await this.runs.get(projectId, r.runId).catch(() => null);
    if (!run) return none;
    if (isTimedOutTwice(run)) return { noChange: null, timedOutTwice: true };
    if (!isNoChangeBuild(run)) return none;
    const catchUpDone = this.catchUps
      ? await this.catchUps.doneFor(projectId, ticket.id).catch(() => null)
      : null;
    // AI-1056: a manual update's build that said the change is already present ends as Done.
    const said = alreadyPresentReason(run.summary);
    const manual =
      said !== null && this.catchUps
        ? await this.catchUps.isManualUpdate(projectId, ticket.id).catch(() => false)
        : false;
    return {
      noChange: { catchUpDone, alreadyPresent: manual ? said : null },
      timedOutTwice: false,
    };
  }

  private async actOn(
    projectId: string,
    ticket: Ticket,
    base: Pick<TaskContext, "change" | "autoRefine" | "quotaReset">,
  ): Promise<AutopilotAction | null> {
    const failedRun = await this.failedRunOf(projectId, ticket);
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
      const choice = failedTaskChoice(ticket, failedRun, {
        ...base,
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
        restartedToday: restartedSince(current, at.getTime() - DAY_MS),
        sentBack: sentBackTickets(current),
        timeoutSentBack: sentBackTickets(current, "send_back_timeout"),
        evalFixed: evalFixedTickets(current),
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
        state: { actions: withAction(current.actions, action) },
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
      .addComment(projectId, ticket.id, actionComment(action), AUTOPILOT_ACTOR)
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
    const timedOut = action.kind === "send_back_timeout";
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          upNextRank: rankBetween(ranks.at(-1) ?? null, null),
          upNextAt: this.now().toISOString(),
          sentBackReason: timedOut ? TIMEOUT_SENT_BACK : NO_CHANGE_SENT_BACK,
          needsAttention: false,
          needsYouReason: null,
        },
        stage: {
          to: "backlog",
          forced: false,
          reason: timedOut
            ? "Its build timed out on both attempts"
            : "Its build found nothing to change",
        },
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

  /**
   * AI-1327: a "no PR" flag is out of date when the ticket's linked PR is open (a session PR
   * opened after the flag, or one the stall check missed): the flag is cleared, the ticket left in
   * review for the merge to move on. True when it cleared one.
   */
  private async clearedForOpenPr(projectId: string, ticket: Ticket): Promise<boolean> {
    const pr = await this.tracker.getLatestPullRequest(projectId, ticket.id);
    if (pr?.state !== "open") return false;
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      { fields: { needsAttention: false, needsYouReason: null } },
      "system",
    );
    return true;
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
    } else if (action.kind === "send_back_no_change" || action.kind === "send_back_timeout") {
      if (ticket.stage !== "backlog") {
        throw new DomainError(
          "not_acceptable",
          `${ticket.key} left Up next since: refine moved it on`,
        );
      }
      // Refine may have started on it meanwhile.
      await this.runs.cancelForTicket(projectId, ticket.id);
    }
    if (restore?.stage && ticket.stage !== restore.stage) {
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
          ...(action.kind === "send_back_no_change" || action.kind === "send_back_timeout"
            ? { upNextRank: null, upNextAt: null }
            : {}),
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

/** Tickets Autopilot ever sent back to refine with `kind` (default: nothing to change). */
function sentBackTickets(
  state: AutopilotLogState,
  kind: "send_back_no_change" | "send_back_timeout" = "send_back_no_change",
): Set<string> {
  return new Set(state.actions.filter((a) => a.kind === kind).map((a) => a.subject.id));
}
