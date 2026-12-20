import {
  AutopilotAction,
  NeedsYouReason,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  type Ticket,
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
import { freshBuildFlag, type FreshBuilds, type FreshBuildTicket } from "./fresh-builds";
import { FRESH_BUILD_SPENT, freshBuildSpentNote } from "./fresh-build-marks";
import { systemReasonOf } from "./needs-you-reason";
import { AUTOPILOT_ACTOR } from "./permissions";
import type { RunService } from "./runs";

/**
 * Autopilot on `fix_cap` flags (AI-866): a PR whose fix tasks ran out. While Autopilot is on, it
 * presses the flag's button (close the PR, build fresh from main) once per ticket, ever, as soon
 * as the flag is raised or on its next pass, and logs it with Undo. A ticket that reaches
 * `fix_cap` again stays with Andy. Undo stops the fresh build while it runs and puts the flag
 * back, saying the fresh build is spent: the closed PR stays closed.
 */

/** Flagged tickets one pass reads at most (ADR-0191: reads are capped before fan-out). */
export const FRESH_BUILD_SCAN_MAX = 20;

/** Why Autopilot pressed it; logged and commented. */
export const FRESH_BUILD_REASON =
  "Closed the PR and started one fresh build from main: its fix tasks ran out and its checks still failed.";

/** What Autopilot does with a `fix_cap` flag. */
export type FreshBuildChoice =
  { act: true; kind: "fresh_build"; reason: string } | { act: false; why: AutopilotAskReason };

export interface FreshBuildContext extends AutopilotContext {
  /** Tickets Autopilot ever built fresh (undone ones too: the PR was closed). */
  freshBuilt: ReadonlySet<string>;
}

/**
 * The act-or-ask rule for a `fix_cap` flag (null: not one). Ask when Autopilot is off, Andy
 * undid an earlier action on the ticket, the ticket already had its fresh build, or the daily
 * cap is used.
 */
export function freshBuildChoice(
  ticket: FreshBuildTicket,
  ctx: FreshBuildContext,
): FreshBuildChoice | null {
  const flag = freshBuildFlag(ticket);
  if (!flag) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  if (freshBuildSpentNote(flag.note) || ctx.freshBuilt.has(ticket.id)) {
    return { act: false, why: "fresh_build_once" };
  }
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  return { act: true, kind: "fresh_build", reason: FRESH_BUILD_REASON };
}

/** Tickets with a fresh build logged, ever. */
export function freshBuiltTickets(state: Pick<AutopilotLogState, "actions"> | null): Set<string> {
  return new Set(
    (state?.actions ?? []).filter((a) => a.kind === "fresh_build").map((a) => a.subject.id),
  );
}

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-fresh-build", ...fields }));
}

export class AutopilotFreshBuild {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "getTicket" | "listTickets" | "updateTicket" | "addComment"
    >,
    private readonly store: AutopilotLog,
    private readonly fresh: Pick<FreshBuilds, "request">,
    private readonly runs: Pick<RunService, "activeForTicket" | "cancelForTicket">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** A `fix_cap` flag was just raised: pressed once when the rule says so. Never throws. */
  async onFlagged(projectId: string, ticketId: string): Promise<AutopilotAction | null> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused) return null;
      const ticket = await this.tracker.getTicket(projectId, ticketId);
      return ticket ? await this.press(projectId, ticket) : null;
    } catch (err) {
      log("ERROR", "autopilot fresh build failed", { projectId, ticketId, error: String(err) });
      return null;
    }
  }

  /** A pass: the project's open `fix_cap` flags, within `budget` actions. Never throws. */
  async pass(projectId: string, budget: number): Promise<AutopilotAction[]> {
    const taken: AutopilotAction[] = [];
    try {
      const flagged = await this.tracker.listTickets(projectId, { needsAttention: true });
      const due = flagged.filter((t) => freshBuildFlag(t)).slice(0, FRESH_BUILD_SCAN_MAX);
      for (const ticket of due) {
        if (taken.length >= budget) break;
        const action = await this.press(projectId, ticket);
        if (action) taken.push(action);
      }
    } catch (err) {
      log("ERROR", "autopilot fresh build pass failed", { projectId, error: String(err) });
    }
    return taken;
  }

  /**
   * Takes the log's slot, then presses. The slot is taken first, so the press happens once per
   * ticket even when two passes race. A press that fails stays logged, reworded: the flag waits
   * for Andy, and Autopilot doesn't press it again.
   */
  private async press(projectId: string, ticket: Ticket): Promise<AutopilotAction | null> {
    const flag = freshBuildFlag(ticket);
    if (!flag) return null;
    const at = this.now();
    const id = configChangeId();
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      const choice = freshBuildChoice(ticket, {
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
        freshBuilt: freshBuiltTickets(current),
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
    let done = reserved;
    try {
      const outcome = await this.fresh.request(projectId, ticket.id, AUTOPILOT_ACTOR);
      if (outcome.run) done = { ...reserved, runId: outcome.run.id };
      log("INFO", "autopilot built fresh", { projectId, ticket: ticket.key });
    } catch (err) {
      done = {
        ...reserved,
        reason: `Tried to close the PR and build fresh once; it failed (${String(err).slice(0, 200)}), so it waits for you.`,
      };
      log("ERROR", "autopilot couldn't build fresh", {
        projectId,
        ticket: ticket.key,
        error: String(err),
      });
    }
    if (done !== reserved) {
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).map((a) => (a.id === done.id ? done : a)) },
        result: null,
      }));
    }
    await this.tracker
      .addComment(projectId, ticket.id, actionComment(done), AUTOPILOT_ACTOR)
      .catch((err: unknown) =>
        log("ERROR", "autopilot follow-up failed: comment", { projectId, error: String(err) }),
      );
    return done;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): the fresh build is stopped
   * while it runs or taken out of the slot queue, and the `fix_cap` flag is put back as it was. The closed PR stays closed.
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
          "the fresh build already ended: its result is on the ticket",
        );
      }
      await this.runs.cancelForTicket(projectId, ticket.id);
    } else if (ticket.queuedStep !== "build") {
      // Queued for a slot when pressed, and started since: stop the build it started.
      const active = await this.runs.activeForTicket(projectId, ticket.id);
      if (active.length > 0) await this.runs.cancelForTicket(projectId, ticket.id);
    }
    // The fresh build is spent (the PR is closed): the restored note says so.
    const parsed = NeedsYouReason.safeParse(action.restore?.needsYouReason);
    const r = parsed.success ? parsed.data : null;
    const restored =
      r?.kind === "system" && r.cause === "fix_cap" && !freshBuildSpentNote(r.note)
        ? systemReasonOf("fix_cap", `${FRESH_BUILD_SPENT} ${r.note}`, this.now())
        : r;
    await this.tracker.updateTicket(
      projectId,
      ticket.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: restored,
          // A build still queued for a slot leaves the queue with the undo.
          ...(ticket.queuedStep === "build" ? { queuedStep: null, queuedAt: null } : {}),
        },
      },
      actor,
    );
  }
}
