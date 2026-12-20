import {
  AutopilotAction,
  NeedsYouReason,
  configChangeId,
  type AutopilotAskReason,
  type AutopilotLog,
  type AutopilotLogState,
  type EventActor,
  type SystemNeedsYouReason,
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
import { AUTOPILOT_ACTOR, requireCan } from "./permissions";
import type { TicketService } from "./tickets";

/**
 * Autopilot on `epic_sync` flags (AI-865): an epic whose stage couldn't follow its tickets, after
 * the sync's own retries. While Autopilot is on, it presses the flag's button (recompute the
 * epic's stage from its tickets) once per epic per 24 hours, as soon as the flag is raised or on
 * its next pass, and logs it with Undo. Undo puts the flag back; the stage stays what the epic's
 * tickets give it, since every write keeps it there anyway.
 */

const DAY_MS = 86_400_000;

/** Flagged epics one pass reads at most (ADR-0191: reads are capped before fan-out). */
export const EPIC_SYNC_SCAN_MAX = 20;

/** Why Autopilot pressed it; logged and commented. */
export const RECOMPUTE_REASON =
  "Recomputed the epic's stage from its tickets: it couldn't follow them, even after 3 retries.";

/** The epic's `epic_sync` flag (only epics get one), when it is open; null otherwise. */
export function epicSyncFlag(
  ticket: Pick<Ticket, "needsAttention" | "archived" | "stage" | "needsYouReason">,
): SystemNeedsYouReason | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  if (ticket.stage === "cancelled") return null;
  const r = ticket.needsYouReason;
  return r?.kind === "system" && r.cause === "epic_sync" ? r : null;
}

/** What Autopilot does with an `epic_sync` flag. */
export type EpicSyncChoice =
  | { act: true; kind: "recompute_epic_stage"; reason: string }
  | { act: false; why: AutopilotAskReason };

export interface EpicSyncContext extends AutopilotContext {
  /** Epics Autopilot recomputed in the last 24 hours (undone ones too: that press was spent). */
  recomputedToday: ReadonlySet<string>;
}

/**
 * The act-or-ask rule for an `epic_sync` flag (null: not one). Ask when Autopilot is off, Andy
 * undid an earlier action on the epic, it already pressed it in the last 24 hours, or the daily cap
 * is used.
 */
export function epicSyncChoice(
  ticket: Pick<Ticket, "id" | "needsAttention" | "archived" | "stage" | "needsYouReason">,
  ctx: EpicSyncContext,
): EpicSyncChoice | null {
  if (!epicSyncFlag(ticket)) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  if (ctx.recomputedToday.has(ticket.id)) return { act: false, why: "recomputed_once" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  return { act: true, kind: "recompute_epic_stage", reason: RECOMPUTE_REASON };
}

/** Epics with a recompute logged after `since`. */
export function recomputedSince(
  state: Pick<AutopilotLogState, "actions"> | null,
  since: number,
): Set<string> {
  return new Set(
    (state?.actions ?? [])
      .filter((a) => a.kind === "recompute_epic_stage" && Date.parse(a.at) > since)
      .map((a) => a.subject.id),
  );
}

function log(severity: "INFO" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "autopilot-epic-sync", ...fields }));
}

export class AutopilotEpicSync {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "getTicket" | "listTickets" | "updateTicket" | "addComment"
    >,
    private readonly store: AutopilotLog,
    private readonly tickets: Pick<TicketService, "recomputeEpicStage">,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /**
   * An `epic_sync` flag was just raised: pressed once when the project's Autopilot is on and the
   * rule says so. Never throws: the ticket write that raised it must not fail on it.
   */
  async onFlagged(projectId: string, epicId: string): Promise<AutopilotAction | null> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project?.autopilot || project.paused) return null;
      const epic = await this.tracker.getTicket(projectId, epicId);
      return epic ? await this.press(projectId, epic) : null;
    } catch (err) {
      log("ERROR", "autopilot epic sync press failed", { projectId, epicId, error: String(err) });
      return null;
    }
  }

  /** A pass: the project's open `epic_sync` flags, within `budget` actions. Never throws. */
  async pass(projectId: string, budget: number): Promise<AutopilotAction[]> {
    const taken: AutopilotAction[] = [];
    try {
      const flagged = await this.tracker.listTickets(projectId, { needsAttention: true });
      const epics = flagged.filter((t) => epicSyncFlag(t)).slice(0, EPIC_SYNC_SCAN_MAX);
      for (const epic of epics) {
        if (taken.length >= budget) break;
        const action = await this.press(projectId, epic);
        if (action) taken.push(action);
      }
    } catch (err) {
      log("ERROR", "autopilot epic sync pass failed", { projectId, error: String(err) });
    }
    return taken;
  }

  /**
   * Takes the log's slot, then presses. The slot is taken first, so a flag the press itself
   * raises (its own write failing) finds it and isn't pressed again. A press that still fails
   * stays logged, reworded, so the once-a-day rule holds.
   */
  private async press(projectId: string, epic: Ticket): Promise<AutopilotAction | null> {
    const flag = epicSyncFlag(epic);
    if (!flag) return null;
    const at = this.now();
    const id = this.newId();
    const reserved = await this.store.update(projectId, (state) => {
      const current = state ?? { actions: [] };
      const choice = epicSyncChoice(epic, {
        enabled: true,
        undone: undoneSubjects(current),
        lastDay: actionsInLastDay(current, at),
        recomputedToday: recomputedSince(current, at.getTime() - DAY_MS),
      });
      if (!choice?.act) return { state: current, result: null };
      const action = AutopilotAction.parse({
        id,
        projectId,
        kind: choice.kind,
        subject: { type: "ticket", id: epic.id, title: `${epic.key}: ${epic.title}`.slice(0, 200) },
        reason: choice.reason,
        at: at.toISOString(),
        pullRequest: null,
        undoneAt: null,
        undoneBy: null,
        restore: { needsYouReason: flag, sentBackReason: epic.sentBackReason },
      });
      return { state: { actions: withAction(current.actions, action) }, result: action };
    });
    if (!reserved) return null;
    let done = reserved;
    try {
      requireCan(AUTOPILOT_ACTOR, "recompute_epic_stage", projectId);
      await this.tickets.recomputeEpicStage(projectId, epic.id, AUTOPILOT_ACTOR);
      log("INFO", "autopilot recomputed an epic's stage", { projectId, epic: epic.key });
    } catch (err) {
      done = {
        ...reserved,
        reason: `Pressed Recompute the epic's stage once; it still failed (${String(err).slice(0, 200)}), so it waits for you.`,
      };
      await this.store.update(projectId, (state) => ({
        state: { actions: (state?.actions ?? []).map((a) => (a.id === done.id ? done : a)) },
        result: null,
      }));
      log("ERROR", "autopilot couldn't recompute an epic's stage", {
        projectId,
        epic: epic.key,
        error: String(err),
      });
    }
    await this.tracker
      .addComment(projectId, epic.id, actionComment(done), AUTOPILOT_ACTOR)
      .catch((err: unknown) =>
        log("ERROR", "autopilot follow-up failed: comment", { projectId, error: String(err) }),
      );
    return done;
  }

  /**
   * Undo (`Autopilot.undo` checked the owner and marked it undone): the `epic_sync` flag is put
   * back as it was, so the epic waits for Andy again. Its stage is left: it follows its tickets.
   */
  async putBack(projectId: string, action: AutopilotAction, actor: EventActor): Promise<void> {
    const epic = await this.tracker.getTicket(projectId, action.subject.id);
    if (!epic) throw new DomainError("invalid_reference", `ticket ${action.subject.id} not found`);
    const reason = NeedsYouReason.safeParse(action.restore?.needsYouReason);
    await this.tracker.updateTicket(
      projectId,
      epic.id,
      {
        fields: {
          needsAttention: true,
          needsYouReason: reason.success ? reason.data : null,
        },
      },
      actor,
    );
  }
}
