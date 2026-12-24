import type { AutopilotAskReason, AutopilotLogState, Ticket } from "@andy/contracts";
import {
  AUTOPILOT_LIMITS,
  actionsInLastDay,
  undoneSubjects,
  type AutopilotContext,
} from "./autopilot";
import { AutopilotFixBuild, type FixBuildRule } from "./autopilot-deploy-fix";

/**
 * Autopilot on `eval_regressed` flags (AI-1181): the weekly eval run on main scored worse and its
 * fix ticket was filed in Ready (AI-1163). While Autopilot is on, it presses the flag's button
 * (Start fix build) once per ticket, ever, on its next pass, and logs it with Undo. The build's
 * prompt carries the ticket, whose agent output and commit titles stay untrusted data there. A
 * fix build that failed leaves the ticket with Andy: Autopilot never starts a second one.
 */

/** Why Autopilot pressed it; logged and commented. */
export const EVAL_FIX_REASON =
  "Started one fix build: the weekly eval run on main scored worse, and the build gets the cases that got worse and the changes merged since.";

/** The ticket fields the rule reads off an `eval_regressed` flag. */
export type EvalFixTicket = Pick<
  Ticket,
  "id" | "needsAttention" | "archived" | "stage" | "needsYouReason"
>;

/** What Autopilot does with an `eval_regressed` flag. */
export type EvalFixChoice =
  { act: true; kind: "eval_fix_build"; reason: string } | { act: false; why: AutopilotAskReason };

export interface EvalFixContext extends AutopilotContext {
  /** Tickets Autopilot ever started an eval fix build on (undone ones too). */
  evalFixed: ReadonlySet<string>;
}

/**
 * The ticket's open `eval_regressed` flag, once the ticket is in Ready (the filer flags it first,
 * then moves it there; a build starts only from Ready); null otherwise.
 */
export function evalFixFlag(ticket: EvalFixTicket): { note: string } | null {
  if (!ticket.needsAttention || ticket.archived || ticket.stage !== "ready") return null;
  const r = ticket.needsYouReason;
  return r?.kind === "system" && r.cause === "eval_regressed" ? { note: r.note } : null;
}

/**
 * The act-or-ask rule for an `eval_regressed` flag (null: not one). Ask when Autopilot is off,
 * Andy undid an earlier action on the ticket, Autopilot already started its one fix build, or the
 * daily cap is used.
 */
export function evalFixChoice(ticket: EvalFixTicket, ctx: EvalFixContext): EvalFixChoice | null {
  if (!evalFixFlag(ticket)) return null;
  if (!ctx.enabled) return { act: false, why: "off" };
  if (ctx.undone.has(ticket.id)) return { act: false, why: "undone" };
  if (ctx.evalFixed.has(ticket.id)) return { act: false, why: "eval_fix_once" };
  if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return { act: false, why: "daily_cap" };
  return { act: true, kind: "eval_fix_build", reason: EVAL_FIX_REASON };
}

/** Tickets with an eval fix build logged, ever. */
export function evalFixedTickets(state: Pick<AutopilotLogState, "actions"> | null): Set<string> {
  return new Set(
    (state?.actions ?? []).filter((a) => a.kind === "eval_fix_build").map((a) => a.subject.id),
  );
}

/** AI-1181: the `eval_regressed` flag's rule. */
export const EVAL_FIX_RULE: FixBuildRule = {
  component: "autopilot-eval-fix",
  flagged: (t) => evalFixFlag(t) !== null,
  choose: (ticket, current, at) =>
    evalFixChoice(ticket, {
      enabled: true,
      undone: undoneSubjects(current),
      lastDay: actionsInLastDay(current, at),
      evalFixed: evalFixedTickets(current),
    }),
  // The filer has already written the ticket in full; nothing lands later.
  settleMs: 0,
  couldntStart: (error) =>
    `Tried to start one fix build for the eval score drop; it couldn't start (${error}), so it waits for you.`,
};

/** AI-1181: Autopilot's fix build on an `eval_regressed` flag. */
export class AutopilotEvalFix extends AutopilotFixBuild {
  protected readonly rule = EVAL_FIX_RULE;
}
