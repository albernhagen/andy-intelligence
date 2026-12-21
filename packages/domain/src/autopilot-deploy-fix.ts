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

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-deploy-fix", ...fields }));
}

export class AutopilotDeployFix {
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

  /** A pass: the project's open `deploy_failed` flags, within `budget` actions. Never throws. */
  async pass(projectId: string, budget: number): Promise<AutopilotAction[]> {
    const taken: AutopilotAction[] = [];
    try {
      const flagged = await this.tracker.listTickets(projectId, { needsAttention: true });
      const settled = this.now().getTime() - DEPLOY_FIX_SETTLE_MS;
      const open = flagged.filter((t) => deployFixFlag(t));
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
      log("ERROR", "autopilot deploy fix pass failed", { projectId, error: String(err) });
    }
    return taken;
  }

  /** Queues an Autopilot pass just after the flag raised at `flagAt` has settled. Never throws. */
  private async queuePass(projectId: string, flagAt: number): Promise<void> {
    if (!this.queue) return;
    const at = new Date(flagAt + DEPLOY_FIX_SETTLE_MS + 60_000).toISOString();
    await this.queue
      .scheduleCheck({ kind: "autopilot_retry", projectId, at })
      .catch((err: unknown) =>
        log("ERROR", "autopilot deploy fix pass not queued", { projectId, error: String(err) }),
      );
  }

  /**
   * Takes the log's slot, then starts the build. The slot is taken first, so the start happens
   * once per ticket even when two passes race. A start that fails stays logged, reworded: the
   * flag waits for Andy, and Autopilot doesn't try again.
   */
  private async press(projectId: string, ticket: Ticket): Promise<AutopilotAction | null> {
    if (!deployFixFlag(ticket)) return null;
    const at = this.now();
    const id = configChangeId();
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      const choice = deployFixChoice(ticket, {
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
        deployFixed: deployFixedTickets(current),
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
      log("INFO", "autopilot started a deploy fix build", {
        projectId,
        ticket: ticket.key,
        runId: run.id,
      });
    } catch (err) {
      done = {
        ...reserved,
        reason: `Tried to start one fix build for the failed deploy; it couldn't start (${String(err).slice(0, 200)}), so it waits for you.`,
      };
      log("ERROR", "autopilot couldn't start a deploy fix build", {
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
        log("ERROR", "autopilot follow-up failed: comment", { projectId, error: String(err) }),
      );
    return done;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): the fix build is stopped while
   * it runs (refused once it ended: its result is on the ticket), and the `deploy_failed` flag is
   * put back as it was.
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
