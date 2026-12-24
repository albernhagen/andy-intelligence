import {
  AutopilotAction,
  NeedsYouReason,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  type Ticket,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionComment,
  actionsInLastDay,
  undoneSubjects,
  withAction,
  type AutopilotContext,
} from "./autopilot";
import { DomainError } from "./errors";
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import type { RunService } from "./runs";

/**
 * Autopilot on `deploy_failed` flags (AI-867): the deploy of a ticket's change failed. While
 * Autopilot is on, it presses the flag's button (Start a fix build) once per ticket, ever, on its
 * next pass, and logs it with Undo. The fix build's prompt carries the failed deploy's job names
 * and log end (`deploy-failure-context.ts`). A ticket flagged `deploy_failed` again stays with
 * Andy. Undo stops the fix build while it runs and puts the flag back.
 */

/** Flagged tickets one pass reads at most (ADR-0191: reads are capped before fan-out). */
export const DEPLOY_FIX_SCAN_MAX = 20;

/**
 * How long a `deploy_failed` flag waits before Autopilot starts its fix build: the deploy job
 * reports its failure while it still runs, so its log and conclusion land a little later.
 */
export const DEPLOY_FIX_SETTLE_MS = 5 * 60_000;

/** Why Autopilot pressed it; logged and commented. */
export const DEPLOY_FIX_REASON =
  "Started one fix build: the deploy of this ticket's change failed, and the build gets the failed deploy's jobs and log end.";

/** The ticket fields the rule reads off a `deploy_failed` flag. */
export type DeployFixTicket = Pick<
  Ticket,
  "id" | "needsAttention" | "archived" | "stage" | "needsYouReason"
>;

/** What Autopilot does with a `deploy_failed` flag. */
export type DeployFixChoice =
  { act: true; kind: "deploy_fix_build"; reason: string } | { act: false; why: AutopilotAskReason };

export interface DeployFixContext extends AutopilotContext {
  /** Tickets Autopilot ever started a deploy fix build on (undone ones too). */
  deployFixed: ReadonlySet<string>;
}

/** The ticket's open `deploy_failed` flag; null otherwise. */
export function deployFixFlag(ticket: DeployFixTicket): { note: string } | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  if (ticket.stage === "cancelled" || ticket.stage === "done") return null;
  const r = ticket.needsYouReason;
  return r?.kind === "system" && r.cause === "deploy_failed" ? { note: r.note } : null;
}

/**
 * The act-or-ask rule for a `deploy_failed` flag (null: not one). Ask when Autopilot is off, Andy
 * undid an earlier action on the ticket, Autopilot already started its one fix build, or the
 * daily cap is used.
 */
export function deployFixChoice(
  ticket: DeployFixTicket,
  ctx: DeployFixContext,
): DeployFixChoice | null {
  if (!deployFixFlag(ticket)) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  if (ctx.deployFixed.has(ticket.id)) return { act: false, why: "deploy_fix_once" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  return { act: true, kind: "deploy_fix_build", reason: DEPLOY_FIX_REASON };
}

/** Tickets with a deploy fix build logged, ever. */
export function deployFixedTickets(state: Pick<AutopilotLogState, "actions"> | null): Set<string> {
  return new Set(
    (state?.actions ?? []).filter((a) => a.kind === "deploy_fix_build").map((a) => a.subject.id),
  );
}

/** What Autopilot does with a flag a fix build settles (AI-867, AI-1181). */
export type FixBuildChoice =
  | { act: true; kind: "deploy_fix_build" | "eval_fix_build"; reason: string }
  | { act: false; why: AutopilotAskReason };

/**
 * One flag whose button is Start a fix build, pressed by Autopilot once per ticket (AI-867,
 * AI-1181): the flag it reads, its act-or-ask rule against the log, and its log words.
 */
export interface FixBuildRule {
  /** Names the rule in structured logs. */
  component: string;
  /** The ticket's open flag this rule presses. */
  flagged: (ticket: Ticket) => boolean;
  /** The act-or-ask rule while Autopilot is on, against the log as it stands. */
  choose: (ticket: Ticket, log: AutopilotLogState, at: Date) => FixBuildChoice | null;
  /** How long a flag waits before Autopilot presses it (0: on the next pass). */
  settleMs: number;
  /** The logged reason when the build couldn't start. */
  couldntStart: (error: string) => string;
}

/** AI-867: the `deploy_failed` flag's rule. */
export const DEPLOY_FIX_RULE: FixBuildRule = {
  component: "autopilot-deploy-fix",
  flagged: (t) => deployFixFlag(t) !== null,
  choose: (ticket, current, at) =>
    deployFixChoice(ticket, {
      enabled: true,
      undone: undoneSubjects(current),
      lastDay: actionsInLastDay(current, at),
      deployFixed: deployFixedTickets(current),
    }),
  settleMs: DEPLOY_FIX_SETTLE_MS,
  couldntStart: (error) =>
    `Tried to start one fix build for the failed deploy; it couldn't start (${error}), so it waits for you.`,
};

/**
 * Presses one fix-build flag on Autopilot's pass, logs it with Undo, and puts the flag back on
 * Undo. `AutopilotDeployFix` and `AutopilotEvalFix` are its two rules.
 */
export abstract class AutopilotFixBuild {
  /** The flag this slice presses and its rule. */
  protected abstract readonly rule: FixBuildRule;

  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getTicket" | "listTickets" | "updateTicket" | "addComment"
    >,
    private readonly store: AutopilotLog,
    private readonly runs: Pick<RunService, "start" | "activeForTicket" | "cancelForTicket">,
    private readonly now: () => Date = () => new Date(),
    /** Queues the pass once a flag has settled; null: none (the next pass). */
    private readonly queue: Pick<WatchdogQueue, "scheduleCheck"> | null = null,
  ) {}

  private log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
    console.log(JSON.stringify({ severity, message, component: this.rule.component, ...fields }));
  }

  /** A pass: the project's open flags of this rule, within `budget` actions. Never throws. */
  async pass(projectId: string, budget: number): Promise<AutopilotAction[]> {
    const taken: AutopilotAction[] = [];
    try {
      const flagged = await this.tracker.listTickets(projectId, { needsAttention: true });
      const settled = this.now().getTime() - this.rule.settleMs;
      const open = flagged.filter((t) => this.rule.flagged(t));
      const flagAt = (t: Ticket) => Date.parse(t.needsYouReason?.at ?? "");
      const due = open.filter((t) => flagAt(t) <= settled).slice(0, DEPLOY_FIX_SCAN_MAX);
      // A flag still settling: queue a pass for when it has, so the fix build starts even when
      // nothing else wakes the project.
      const waiting = open.map(flagAt).filter((at) => at > settled);
      if (waiting.length > 0) await this.queuePass(projectId, Math.min(...waiting));
      for (const ticket of due) {
        if (taken.length >= budget) break;
        const action = await this.press(projectId, ticket);
        if (action) taken.push(action);
      }
    } catch (err) {
      this.log("ERROR", "autopilot fix build pass failed", { projectId, error: String(err) });
    }
    return taken;
  }

  /** Queues an Autopilot pass just after the flag raised at `flagAt` has settled. Never throws. */
  private async queuePass(projectId: string, flagAt: number): Promise<void> {
    if (!this.queue) return;
    const at = new Date(flagAt + this.rule.settleMs + 60_000).toISOString();
    await this.queue
      .scheduleCheck({ kind: "autopilot_retry", projectId, at })
      .catch((err: unknown) =>
        this.log("ERROR", "autopilot fix build pass not queued", { projectId, error: String(err) }),
      );
  }

  /**
   * Takes the log's slot, then starts the build. The slot is taken first, so the start happens
   * once per ticket even when two passes race. A start that fails stays logged, reworded: the
   * flag waits for Andy, and Autopilot doesn't try again.
   */
  private async press(projectId: string, ticket: Ticket): Promise<AutopilotAction | null> {
    if (!this.rule.flagged(ticket)) return null;
    const at = this.now();
    const id = configChangeId();
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      const choice = this.rule.choose(ticket, current, at);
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
          needsYouReason: ticket.needsYouReason,
          sentBackReason: ticket.sentBackReason,
        },
      });
      return { state: { actions: withAction(current.actions, action) }, result: action };
    });
    if (!reserved) return null;
    let done: AutopilotAction;
    try {
      requireCan(AUTOPILOT_ACTOR, "start_run", projectId);
      // An automatic start: the per-ticket build cap, the dials and the spend caps all hold.
      const run = await this.runs.start(projectId, ticket.id, "build");
      done = { ...reserved, runId: run.id };
      this.log("INFO", "autopilot started a fix build", {
        projectId,
        ticket: ticket.key,
        runId: run.id,
      });
    } catch (err) {
      done = {
        ...reserved,
        reason: this.rule.couldntStart(String(err).slice(0, 200)),
      };
      this.log("ERROR", "autopilot couldn't start a fix build", {
        projectId,
        ticket: ticket.key,
        error: String(err),
      });
    }
    await this.store.update(projectId, (state) => ({
      state: { actions: (state?.actions ?? []).map((a) => (a.id === done.id ? done : a)) },
      result: null,
    }));
    await this.tracker
      .addComment(projectId, ticket.id, actionComment(done), AUTOPILOT_ACTOR)
      .catch((err: unknown) =>
        this.log("ERROR", "autopilot follow-up failed: comment", { projectId, error: String(err) }),
      );
    return done;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): the fix build is stopped while
   * it runs (refused once it ended: its result is on the ticket), and the flag is put back as it
   * was.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    const ticket = await this.tracker.getTicket(projectId, action.subject.id);
    if (!ticket)
      throw new DomainError("invalid_reference", `ticket ${action.subject.id} not found`);
    if (action.runId) {
      const active = await this.runs.activeForTicket(projectId, ticket.id);
      if (!active.some((r) => r.id === action.runId)) {
        throw new DomainError(
          "not_acceptable",
          "the fix build already ended: its result is on the ticket",
        );
      }
      await this.runs.cancelForTicket(projectId, ticket.id);
    }
    const reason = NeedsYouReason.safeParse(action.restore?.needsYouReason);
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      { fields: { needsAttention: true, needsYouReason: reason.success ? reason.data : null } },
      actor,
    );
  }
}

/** AI-867: Autopilot's fix build on a `deploy_failed` flag. */
export class AutopilotDeployFix extends AutopilotFixBuild {
  protected readonly rule = DEPLOY_FIX_RULE;
}
