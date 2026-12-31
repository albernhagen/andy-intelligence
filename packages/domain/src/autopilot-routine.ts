import {
  AutopilotAction,
  NeedsYouReason,
  compareRanks,
  configChangeId,
  type AutopilotActionKind,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  type NeedsYouCause,
  type StartFailure,
  type StartRefusal,
  type SystemNeedsYouReason,
  type Ticket,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionComment,
  actedSince,
  actionsInLastDay,
  askedContext,
  askedField,
  repairsInLastDay,
  repairsSpent,
  undoneSubjects,
  type AutopilotContext,
  type DoAllOutcome,
  withAction,
} from "./autopilot";
import { isHaltingTicket } from "./critical-blockers";
import { checkDor, heldGaps } from "./dor";
import { DomainError } from "./errors";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import { rankBetween } from "./ranks";
import { readyRepairReason } from "./refine-gate";
import { START_RETRY_WAIT_MS, type RunService } from "./runs";
import { startFailureOf, startRefusalOf } from "./start-refusal";
import type { TicketService } from "./tickets";

/**
 * Autopilot on routine Needs-you flags (AI-924, ADR-0312), the two that filled Andy's inbox on
 * Dec 14: a task that couldn't start (`start_failed`) because its agent task wasn't dispatched
 * (the GitHub App's hourly limit) is started again once the hour has passed; a not-ready Up next
 * ticket (`not_ready`) is refined once more, told what the Ready checklist misses, and that refine
 * may fill or rewrite exactly those fields (`readyRepairFills`). Each is logged with Undo, once per
 * ticket (a retry once per 24 hours), within `AUTOPILOT_LIMITS`.
 *
 * AI-868 (ADR-0355): the flag stores what refused the start. A cap or dispatch refusal is started
 * again once an hour has passed; a routing, model pin or builds-off refusal once its cause has
 * cleared (`RunService.startCleared`: a route resolves, builds are on).
 */

/**
 * The routine causes and the one action that settles each: Autopilot's rules here, and the batch
 * "Do all" on an inbox group (AI-925) use the same list.
 */
export const ROUTINE_ACTIONS = {
  start_failed: { kind: "retry_start", label: "Start again" },
  not_ready: { kind: "refine_again", label: "Refine again" },
} as const satisfies Partial<Record<NeedsYouCause, { kind: AutopilotActionKind; label: string }>>;

export type RoutineCause = keyof typeof ROUTINE_ACTIONS;
type RoutineKind = (typeof ROUTINE_ACTIONS)[RoutineCause]["kind"];

const ROUTINE_KINDS: ReadonlySet<AutopilotActionKind> = new Set(
  Object.values(ROUTINE_ACTIONS).map((a) => a.kind),
);

/** Whether an Autopilot action is one of these rules' (its Undo is `AutopilotRoutine.putBack`). */
export const isRoutineKind = (kind: AutopilotActionKind): boolean => ROUTINE_KINDS.has(kind);

/** Flagged tickets one pass reads at most (ADR-0191). */
export const ROUTINE_SCAN_MAX = 50;

const DAY_MS = 86_400_000;

/** A ticket as far as the rules read it (the inbox's "Why you" passes the same shape). */
export type RoutineTicket = Pick<
  Ticket,
  "id" | "stage" | "archived" | "needsAttention" | "needsYouReason"
> &
  Partial<Pick<Ticket, "title" | "upNextRank" | "refineAssumptions">>;

/** A routine flag on a ticket, and the task its action starts. */
export interface RoutineFlag {
  cause: RoutineCause;
  reason: SystemNeedsYouReason;
  step: "refine" | "build";
}

/**
 * The ticket's routine flag, or null: a system flag of a routine cause on a ticket whose task
 * Autopilot can start (refine in Up next, build in Ready). Halting blockers are never its.
 */
export function routineFlag(ticket: RoutineTicket): RoutineFlag | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  if (isHaltingTicket(ticket)) return null;
  const r = ticket.needsYouReason;
  if (r?.kind !== "system") return null;
  const upNext = ticket.stage === "backlog" && (ticket.upNextRank ?? null) !== null;
  if (r.cause === "start_failed") {
    const step = ticket.stage === "ready" ? "build" : upNext ? "refine" : null;
    return step ? { cause: r.cause, reason: r, step } : null;
  }
  if (r.cause === "not_ready" && upNext) return { cause: r.cause, reason: r, step: "refine" };
  return null;
}

export interface RoutineContext extends AutopilotContext {
  /** Tickets Autopilot started again after a failed start in the last 24 hours. */
  retried: ReadonlySet<string>;
  /** Tickets with every repair refine for the Ready checklist spent (AI-1045: `repairTries`). */
  refined: ReadonlySet<string>;
  /**
   * Autopilot's repair refines in the last 24 hours (AI-1045): they have their own cap,
   * `repairsPerDay`, apart from the shared `perDay`. Absent: none.
   */
  repairsLastDay?: number;
  now: Date;
  /**
   * Tickets whose start refusal waiting on Andy's change (routing, model pin, builds off) has
   * cleared (AI-868). Absent: none known to have, so the rule asks.
   */
  cleared?: ReadonlySet<string> | undefined;
}

/** Refusals that clear when Andy changes something; the others clear with time (AI-868). */
const CHANGE_CLEARS: ReadonlySet<StartRefusal> = new Set(["routing", "model_pin", "builds_off"]);

/** Whether the refusal clears only on Andy's change, so the routine checks it first. */
const clearsOnChange = (start: StartFailure): boolean => CHANGE_CLEARS.has(start.refusedBy);

/** What Autopilot's log says it did, per refusal. */
const RETRY_REASON: Record<StartRefusal, string> = {
  routing: "the model settings left no usable route, and now one resolves.",
  model_pin: "the ticket's model pin wasn't usable, and now a route resolves.",
  builds_off: "the project's builds were off, and now they are on.",
  cap: "a cap refused it (a full agent task slot, the spend cap or the quota reserve), and an hour has passed.",
  dispatch:
    "GitHub refused its agent task (often for the hourly API limit) or starting it hit an error, and an hour has passed.",
};

/**
 * Why a start refusal stays Andy's for now (AI-868), or null: one waiting on his change until it
 * cleared, a retry once per 24 hours, a cap or dispatch refusal until an hour has passed.
 */
function startAsk(
  ticketId: string,
  start: StartFailure,
  flaggedAt: string,
  ctx: RoutineContext,
): AutopilotAskReason | null {
  const onChange = clearsOnChange(start);
  if (onChange && !ctx.cleared?.has(ticketId)) {
    return start.refusedBy === "builds_off" ? "builds_off" : "fix_route";
  }
  if (ctx.retried.has(ticketId)) return "restarted_once";
  if (!onChange && ctx.now.getTime() - Date.parse(flaggedAt) < START_RETRY_WAIT_MS) {
    return start.refusedBy === "cap" ? "waits_for_cap" : "waits_for_reset";
  }
  return null;
}

export type RoutineChoice =
  | { act: true; kind: RoutineKind; step: "refine" | "build"; reason: string }
  | { act: false; why: AutopilotAskReason };

/**
 * The act-or-ask rule for a routine flag (null: not one). Ask when Autopilot is off, Andy undid
 * an earlier action on it, it is a settings problem a retry repeats, it already acted once, the
 * limit window hasn't passed, held questions wait, or the daily cap is used.
 */
export function routineChoice(ticket: RoutineTicket, ctx: RoutineContext): RoutineChoice | null {
  const flag = routineFlag(ticket);
  if (!flag) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  const start = startFailureOf(flag.reason);
  // AI-868: refused for none of the five (no repo, the ticket changed): no rule starts it again.
  if (flag.cause === "start_failed" && !start) return { act: false, why: "no_rule" };
  if (start) {
    const why = startAsk(ticket.id, start, flag.reason.at, ctx);
    if (why) return { act: false, why };
    if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  } else {
    // A held question is Andy's to answer or accept; refine would hold it again.
    if (heldGaps(ticket).length > 0) return { act: false, why: "held_questions" };
    if (ctx.refined.has(ticket.id)) return { act: false, why: "refined_once" };
    // AI-1045: a repair refine has its own cap, so the shared one never holds it back.
    if ((ctx.repairsLastDay ?? 0) >= AUTOPILOT_LIMITS.repairsPerDay) {
      return { act: false, why: "daily_cap" };
    }
  }
  return start
    ? {
        act: true,
        kind: "retry_start",
        step: flag.step,
        reason: `Started the ${flag.step} task again: it couldn't start because ${RETRY_REASON[start.refusedBy]}`,
      }
    : {
        act: true,
        kind: "refine_again",
        step: "refine",
        reason:
          "Refined it again, told exactly what the Ready checklist misses, so it can fill those fields.",
      };
}

/** The rule's context for a project, from its stored log. */
export function routineContext(state: AutopilotLogState | null, now: Date): RoutineContext {
  const actions = state?.actions ?? [];
  const since = now.getTime() - DAY_MS;
  return {
    enabled: true,
    undone: undoneSubjects(state),
    lastDay: actionsInLastDay(state, now),
    retried: new Set(
      actions
        .filter((a) => a.kind === "retry_start" && Date.parse(a.at) > since)
        .map((a) => a.subject.id),
    ),
    refined: repairsSpent(actions),
    repairsLastDay: repairsInLastDay(actions, now),
    now,
  };
}

/**
 * The rule for a routine flag when Andy asks with Do all (AI-925): his click is the switch and
 * Autopilot's daily caps aren't his, nor the repair tries per ticket (AI-1045), but every other
 * check holds (the hour after a refused start, once a day, held questions). Null: not one.
 */
export function routineAskedChoice(
  ticket: RoutineTicket,
  state: AutopilotLogState | null,
  now: Date,
  cleared?: ReadonlySet<string>,
): RoutineChoice | null {
  const flag = routineFlag(ticket);
  if (!flag) return null;
  const current = state ?? { actions: [] };
  if (actedSince(current, ticket.id, Date.parse(flag.reason.at), true)) {
    return { act: false, why: "acted_already" };
  }
  // AI-1045: his click also skips the repair tries per ticket and their daily cap.
  return routineChoice(ticket, {
    ...routineContext(current, now),
    ...askedContext(),
    refined: new Set(),
    repairsLastDay: 0,
    cleared,
  });
}

/** A system reason without its stored start refusal. */
function withoutStart(r: SystemNeedsYouReason): Omit<SystemNeedsYouReason, "start" | "startCode"> {
  const { start: _start, startCode: _code, ...rest } = r;
  return rest;
}

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-routine", ...fields }));
}

/** The log entry Autopilot keeps for settling a routine flag, with what Undo puts back. */
function routineAction(o: {
  id: string;
  projectId: string;
  ticket: Ticket;
  choice: { kind: AutopilotAction["kind"]; reason: string };
  at: Date;
  asked: EventActor | null;
  stage: "backlog" | "ready";
  flag: NonNullable<ReturnType<typeof routineFlag>>;
}): AutopilotAction {
  const { id, projectId, ticket, choice, at, asked, stage, flag } = o;
  return AutopilotAction.parse({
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
    ...askedField(asked),
    restore: {
      stage,
      needsYouReason: flag.reason,
      sentBackReason: ticket.sentBackReason,
      ...(choice.kind === "refine_again"
        ? {
            fields: {
              acceptanceCriteria: ticket.acceptanceCriteria,
              size: ticket.size,
              sizeReason: ticket.sizeReason,
            },
          }
        : {}),
    },
  });
}

export class AutopilotRoutine {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "getTicket" | "listTickets" | "updateTicket" | "addComment"
    >,
    private readonly store: AutopilotLog,
    private readonly runs: Pick<
      RunService,
      "start" | "activeForTicket" | "cancelForTicket" | "startCleared"
    >,
    private readonly tickets: Pick<TicketService, "move">,
    /** AI-935: queues the next-day pass after a refused retry; null: none (the next pass). */
    private readonly queue: Pick<WatchdogQueue, "scheduleCheck"> | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /** Settles the project's routine flags, oldest first, at most `budget`. Never throws. */
  async pass(projectId: string, budget: number): Promise<AutopilotAction[]> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused || budget <= 0) return [];
      const flagged = (await this.tracker.listTickets(projectId, { needsAttention: true }))
        .flatMap((t) => {
          const flag = routineFlag(t);
          return flag ? [{ ticket: t, at: flag.reason.at }] : [];
        })
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(0, ROUTINE_SCAN_MAX)
        .map((f) => f.ticket);
      const taken: AutopilotAction[] = [];
      for (const ticket of flagged) {
        if (taken.length >= budget) break;
        const result = await this.actOn(projectId, ticket, null);
        if (result.outcome === "done") taken.push(result.action);
      }
      return taken;
    } catch (err) {
      log("ERROR", "autopilot routine pass failed", { projectId, error: String(err) });
      return [];
    }
  }

  /**
   * Andy's Do all on one routine flag (AI-925): settled by the same rule, as Autopilot, logged as
   * asked by him with its Undo. Never throws.
   */
  async actNow(projectId: string, ticketId: string, asked: EventActor): Promise<DoAllOutcome> {
    try {
      const ticket = await this.tracker.getTicket(projectId, ticketId);
      if (!ticket) return { outcome: "failed", error: `ticket ${ticketId} not found` };
      return await this.actOn(projectId, ticket, asked);
    } catch (err) {
      return { outcome: "failed", error: String(err) };
    }
  }

  /**
   * Autopilot's own repair refine on one ticket, now (AI-1015: after it accepted the ticket's held
   * questions), under its own rule and caps. Never throws.
   */
  async actOwn(projectId: string, ticketId: string): Promise<DoAllOutcome> {
    try {
      const ticket = await this.tracker.getTicket(projectId, ticketId);
      if (!ticket) return { outcome: "failed", error: `ticket ${ticketId} not found` };
      return await this.actOn(projectId, ticket, null);
    } catch (err) {
      return { outcome: "failed", error: String(err) };
    }
  }

  private async actOn(
    projectId: string,
    ticket: Ticket,
    asked: EventActor | null,
  ): Promise<DoAllOutcome> {
    const flag = routineFlag(ticket);
    const stage = ticket.stage === "backlog" || ticket.stage === "ready" ? ticket.stage : null;
    if (!flag || !stage) return { outcome: "skipped", why: "acted_already" };
    const flaggedAt = Date.parse(flag.reason.at);
    const cleared = await this.clearedFor(projectId, ticket, flag);
    const at = this.now();
    const id = this.newId();
    // Choose and take the slot in one atomic step, from the log as stored now.
    const reserved = await this.store.update<AutopilotAction | AutopilotAskReason>(
      projectId,
      (state) => {
        const current = state ?? { actions: [] };
        // Once per flag: a concurrent pass that already acted on it leaves it alone.
        if (actedSince(current, ticket.id, flaggedAt, asked !== null)) {
          return { state: current, result: "acted_already" };
        }
        const choice = asked
          ? routineAskedChoice(ticket, current, at, cleared)
          : routineChoice(ticket, { ...routineContext(current, at), cleared });
        if (!choice) return { state: current, result: "acted_already" };
        if (!choice.act) return { state: current, result: choice.why };
        const action = routineAction({ id, projectId, ticket, choice, at, asked, stage, flag });
        return {
          state: { actions: withAction(current.actions, action) },
          result: action,
        };
      },
    );
    if (typeof reserved === "string") return { outcome: "skipped", why: reserved };
    let runId: string;
    try {
      runId = await this.perform(projectId, ticket, flag.step, reserved);
    } catch (err) {
      // The start was refused again, whatever refused it: keep the attempt logged, so it counts
      // against the daily cap and the once-a-day retry instead of repeating on every pass
      // (R-AI-924, R-AI-868). The flag stores this refusal, or none of the five.
      if (reserved.kind === "retry_start" && err instanceof DomainError) {
        const refusedBy = startRefusalOf(err);
        await this.keepRefused(projectId, ticket, reserved, err.message, {
          start: refusedBy ? { refusedBy, step: flag.step } : null,
          code: err.code,
        });
        return { outcome: "failed", error: err.message };
      }
      // Not done (a refine again that failed, an unexpected error): give the slot back; the
      // ticket still waits in Needs-you as before.
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).filter((a) => a.id !== reserved.id) },
        result: null,
      }));
      log("ERROR", "autopilot couldn't settle a routine flag", {
        projectId,
        ticket: ticket.key,
        kind: reserved.kind,
        error: String(err),
      });
      return { outcome: "failed", error: err instanceof Error ? err.message : String(err) };
    }
    const done = { ...reserved, runId };
    const failed = (what: string) => (err: unknown) =>
      log("ERROR", `autopilot follow-up failed: ${what}`, {
        projectId,
        actionId: done.id,
        error: String(err),
      });
    await this.store
      .update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).map((a) => (a.id === done.id ? done : a)) },
        result: null,
      }))
      .catch(failed("task logged"));
    await this.tracker
      .addComment(projectId, ticket.id, actionComment(done), AUTOPILOT_ACTOR)
      .catch(failed("comment"));
    log("INFO", "autopilot settled a routine flag", {
      projectId,
      ticket: ticket.key,
      kind: done.kind,
      runId,
      askedBy: asked,
    });
    return { outcome: "done", action: done };
  }

  /**
   * A start refused again: the logged attempt says so, and the ticket keeps its flag with a
   * comment, so it waits for Andy until the next day's retry. `start` null: refused for none of
   * the five, so the flag stays Andy's and no retry is queued. Never throws.
   */
  private async keepRefused(
    projectId: string,
    ticket: Ticket,
    action: AutopilotAction,
    error: string,
    refusal: { start: StartFailure | null; code?: string },
  ): Promise<void> {
    const { start, code } = refusal;
    const reason = `${action.reason} It couldn't start again: ${error}`.slice(0, 500);
    await this.store
      .update(projectId, (state) => ({
        state: {
          actions: (state?.actions ?? []).map((a) => (a.id === action.id ? { ...a, reason } : a)),
        },
        result: null,
      }))
      .catch(() => undefined);
    // A fresh flag time, after this attempt: the once-per-flag check then lets the next day's
    // retry through, and the 24-hour `retried` window holds it until then. Only while the ticket
    // still carries the flag Autopilot acted on: a start or a newer flag meanwhile wins.
    const at = new Date(Math.max(this.now().getTime(), Date.parse(action.at) + 1));
    const refreshed = await this.refreshFlag(projectId, ticket, at, start, code).catch(() => false);
    // A pass once the 24 hours are up, so the retry comes even when nothing else wakes the project.
    if (refreshed && start && this.queue) {
      const due = new Date(at.getTime() + DAY_MS + 60_000).toISOString();
      await this.queue
        .scheduleCheck({ kind: "autopilot_retry", projectId, at: due })
        .catch((err: unknown) =>
          log("ERROR", "autopilot next-day retry not queued", { projectId, error: String(err) }),
        );
    }
    await this.tracker
      .addComment(
        projectId,
        ticket.id,
        start
          ? `Autopilot: tried to start it again, but it couldn't start: ${error}. It tries once more after 24 hours, unless you start it first.`
          : `Autopilot: tried to start it again, but it couldn't start: ${error}. Fix what it names, then start it from the ticket.`,
        AUTOPILOT_ACTOR,
      )
      .catch(() => undefined);
    log("ERROR", "autopilot retry refused again", { projectId, ticket: ticket.key, error });
  }

  /**
   * Moves the ticket's `start_failed` flag to `at` with what refused the start this time (null:
   * none of the five), if it is still the one Autopilot acted on.
   */
  private async refreshFlag(
    projectId: string,
    ticket: Ticket,
    at: Date,
    start: StartFailure | null,
    code?: string,
  ): Promise<boolean> {
    const before = ticket.needsYouReason;
    const now = await this.tracker.getTicket(projectId, ticket.id);
    const flag = now?.needsYouReason;
    if (
      !now?.needsAttention ||
      flag?.kind !== "system" ||
      flag.cause !== "start_failed" ||
      before?.kind !== "system" ||
      flag.at !== before.at
    ) {
      return false;
    }
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          needsYouReason: {
            ...withoutStart(flag),
            at: at.toISOString(),
            ...(start ? { start } : {}),
            ...(code ? { startCode: code } : {}),
            startRecorded: true,
          },
        },
        ifUpdatedAt: now.updatedAt,
      },
      AUTOPILOT_ACTOR,
    );
    return true;
  }

  /**
   * The ticket, in a set, when its start refusal waits on Andy's change and that has cleared
   * (AI-868); empty otherwise, so the rule asks. A failed check reads as not cleared.
   */
  private async clearedFor(
    projectId: string,
    ticket: Ticket,
    flag: RoutineFlag,
  ): Promise<ReadonlySet<string>> {
    const start = startFailureOf(flag.reason);
    if (!start || !clearsOnChange(start)) return new Set();
    const cleared = await this.runs.startCleared(projectId, ticket, start).catch((err: unknown) => {
      log("ERROR", "autopilot couldn't check a start refusal", {
        projectId,
        ticket: ticket.key,
        error: String(err),
      });
      return false;
    });
    return cleared ? new Set([ticket.id]) : new Set();
  }

  /** Starts the task (its start clears the flag); throws when it didn't start. */
  private async perform(
    projectId: string,
    ticket: Ticket,
    step: RoutineFlag["step"],
    action: AutopilotAction,
  ): Promise<string> {
    requireCan(AUTOPILOT_ACTOR, "start_run", projectId);
    if (action.kind !== "refine_again") {
      // An automatic start: the per-ticket run caps, the dials and the spend caps all hold.
      return (await this.runs.start(projectId, ticket.id, step)).id;
    }
    const missing = checkDor(ticket, 0).missing;
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: { sentBackReason: readyRepairReason(missing) },
        ifUpdatedAt: ticket.updatedAt,
      },
      AUTOPILOT_ACTOR,
    );
    let runId: string;
    try {
      runId = (await this.runs.start(projectId, ticket.id, "refine")).id;
    } catch (err) {
      await this.tracker
        .updateTicket(
          projectId,
          ticket.id,
          { fields: { sentBackReason: ticket.sentBackReason } },
          AUTOPILOT_ACTOR,
        )
        .catch(() => undefined);
      throw err;
    }
    // Only this task's result may repair the ticket (`isReadyRepair`); if the write fails, its
    // result fills only empty fields, as any refine.
    await this.tracker
      .updateTicket(
        projectId,
        ticket.id,
        { fields: { sentBackReason: readyRepairReason(missing, runId) } },
        AUTOPILOT_ACTOR,
      )
      .catch((err: unknown) =>
        log("ERROR", "autopilot repair marker not written", {
          projectId,
          ticket: ticket.key,
          error: String(err),
        }),
      );
    return runId;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): a task still running is
   * cancelled. A retry whose task ended is refused (its result is on the ticket). A refine's
   * fields are put back while the ticket is still in Up next or Ready (back to Up next); refused
   * once it moved on. The Needs-you flag comes back, so the ticket waits for Andy as before.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    const ticket = await this.tracker.getTicket(projectId, action.subject.id);
    if (!ticket)
      throw new DomainError("invalid_reference", `ticket ${action.subject.id} not found`);
    const active = await this.runs.activeForTicket(projectId, ticket.id);
    const running = action.runId ? active.some((r) => r.id === action.runId) : false;
    if (action.kind === "retry_start" && !running) {
      throw new DomainError(
        "not_acceptable",
        "the task Autopilot started again already ended: its result is on the ticket",
      );
    }
    if (action.kind === "refine_again" && ticket.stage !== "backlog" && ticket.stage !== "ready") {
      throw new DomainError("not_acceptable", `${ticket.key} moved on since Autopilot refined it`);
    }
    if (running) await this.runs.cancelForTicket(projectId, ticket.id);
    const restore = action.restore;
    if (restore?.stage && ticket.stage !== restore.stage) {
      await this.tickets.move(projectId, ticket.id, restore.stage, actor, {
        force: true,
        reason: "Undo of an Autopilot action",
      });
    }
    const reason = NeedsYouReason.safeParse(restore?.needsYouReason);
    const upNext =
      restore?.stage === "backlog" && ticket.stage !== "backlog"
        ? await this.endOfUpNext(projectId)
        : {};
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          ...(restore?.fields ?? {}),
          ...upNext,
          needsAttention: true,
          needsYouReason: reason.success ? reason.data : null,
          sentBackReason: restore?.sentBackReason ?? null,
        },
      },
      actor,
    );
  }

  /** An Up next rank after the last one (a ticket moved back to Backlog lands in Ideas). */
  private async endOfUpNext(projectId: string): Promise<{ upNextRank: string; upNextAt: string }> {
    const ranks = (await this.tracker.listTickets(projectId, { upNext: true }))
      .flatMap((t) => t.upNextRank ?? [])
      .sort(compareRanks);
    return {
      upNextRank: rankBetween(ranks.at(-1) ?? null, null),
      upNextAt: this.now().toISOString(),
    };
  }
}
