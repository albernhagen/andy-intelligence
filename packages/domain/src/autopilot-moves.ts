import type {
  AutopilotAskReason,
  AutopilotLogState,
  SystemNeedsYouReason,
  Ticket,
  ToleranceDrop,
  WorkTracker,
} from "@andy/contracts";
import { AUTOPILOT_LIMITS, actedSince, askedContext, type AutopilotContext } from "./autopilot";
import { isHaltingTicket } from "./critical-blockers";
import { CAUSE_RULES } from "./needs-you-reason";
import { toleranceText } from "./tolerance";

/**
 * Autopilot's move-to-Done rule (AI-719, ADR-0265): a flag whose only action is moving the ticket
 * to Done. `AutopilotTasks` takes it; Do all (AI-925) asks it on Andy's click.
 */

/** What Autopilot does with a ticket whose flag's only action is a move to Done (AI-719). */
export type MoveChoice =
  { act: true; kind: "move_to_done"; reason: string } | { act: false; why: AutopilotAskReason };

/** Why Autopilot moved the ticket to Done, by the flag's cause; logged and commented. */
export const MOVE_REASON: Partial<Record<SystemNeedsYouReason["cause"], string>> = {
  verifying_stuck:
    "Moved to Done: its PR merged and it sat in Post-deploy check for over 2 hours, so nothing checked it after the deploy.",
  verifying_moved_by_hand:
    "Moved to Done: it was moved to Post-deploy check by hand, so no post-deploy check looks at it.",
  verify_cap:
    "Moved to Done: its post-deploy checks ended without a verdict, so nothing checked it.",
  review_no_pr:
    "Moved to Done: it sat in In review for over an hour with no PR, so no merge would ever move it on. Its work is on its timeline.",
  // AI-1412: the fallback when the project's drop record can't name the Tolerance (`keptToleranceReason`).
  tolerance_lowered:
    "Moved to Done to keep the lower Tolerance the weekly check set. Autopilot never restores it; Undo brings back this row and its Restore button.",
};

/**
 * AI-1412: a `tolerance_lowered` row is settled by a move to Done, which keeps the lower Tolerance.
 * Its own button, Restore, is Andy's alone (`ToleranceGuard.restore`): Autopilot never presses it.
 */
const KEEPS_LOWER_TOLERANCE = "tolerance_lowered";

/**
 * Why Autopilot moved a `tolerance_lowered` row to Done, naming the Tolerance from and to, from the
 * project's drop record when it is this row's (linked to it, or never linked, as Restore reads it).
 * Null: the record doesn't name it, so `MOVE_REASON` says it without the levels.
 */
export function keptToleranceReason(
  drop: ToleranceDrop | null | undefined,
  ticketId: string,
): string | null {
  if (!drop?.previous || !drop.lowered) return null;
  if (drop.ticketId !== ticketId && drop.ticketId !== null) return null;
  const from = toleranceText(drop.previous);
  const to = toleranceText(drop.lowered);
  const what =
    from === to
      ? `kept the Tolerance at its lowest, ${to}`
      : `kept the lower Tolerance: the weekly check lowered it from ${from} to ${to}`;
  return `Moved to Done and ${what}. Autopilot never restores it; Undo brings back this row and its Restore button.`;
}

/**
 * AI-1412: a lowered-Tolerance row's reason, read from its project (the digest shows it). A failed
 * read gives null, so `MOVE_REASON` says it and one bad read doesn't end an Autopilot pass.
 */
export async function keptReasonOf(
  tracker: Pick<WorkTracker, "getProject">,
  projectId: string,
  ticketId: string,
  flag: SystemNeedsYouReason,
): Promise<string | null> {
  if (flag.cause !== KEEPS_LOWER_TOLERANCE) return null;
  const project = await tracker.getProject(projectId).catch(() => null);
  return keptToleranceReason(project?.toleranceDrop, ticketId);
}

/** The stage a move-to-Done flag (other than `todo`) is settled from, by cause (AI-1012). */
const MOVE_STAGE: Partial<Record<SystemNeedsYouReason["cause"], Ticket["stage"]>> = {
  review_no_pr: "ready_for_review",
};

/**
 * The ticket's system flag, when its only action is a move to Done (`CAUSE_RULES`): a `todo`
 * anywhere open, `review_no_pr` only while the ticket is in Ready for review (AI-1012), the others
 * only while it is in Verifying. AI-1412: also a `tolerance_lowered` row anywhere open, whose move
 * to Done keeps the lower Tolerance. Null otherwise.
 */
export function moveFlag(ticket: Ticket): SystemNeedsYouReason | null {
  if (!ticket.needsAttention || ticket.archived) return null;
  // AI-901: a halting blocker is never Autopilot's to settle.
  if (isHaltingTicket(ticket)) return null;
  if (ticket.stage === "done" || ticket.stage === "cancelled") return null;
  const r = ticket.needsYouReason;
  if (r?.kind !== "system") return null;
  if (r.cause === KEEPS_LOWER_TOLERANCE) return r;
  if (CAUSE_RULES[r.cause].action.kind !== "move") return null;
  if (r.cause !== "todo" && ticket.stage !== (MOVE_STAGE[r.cause] ?? "verifying")) return null;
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

/**
 * The rule for a move-to-Done flag when Andy asks with Do all (AI-925), from the log as stored:
 * left alone when an action already took it since it was flagged. Null: not one.
 */
export function moveAskedChoice(
  ticket: Ticket,
  state: AutopilotLogState | null,
): MoveChoice | null {
  const flag = moveFlag(ticket);
  if (!flag) return null;
  if (state && actedSince(state, ticket.id, Date.parse(flag.at), true)) {
    return { act: false, why: "acted_already" };
  }
  return moveChoice(ticket, askedContext());
}

/**
 * AI-1327: a "no PR" flag is out of date when the ticket's linked PR is open (a session PR opened
 * after the flag, or one the stall check missed): the flag is cleared, the ticket left in review
 * for the merge to move on. "open" when it cleared one; "unread" when the PR read failed (logged,
 * so one bad read doesn't end an Autopilot pass); "none" otherwise.
 */
export async function clearedForOpenPr(
  tracker: Pick<WorkTracker, "getLatestPullRequest" | "updateTicket">,
  projectId: string,
  ticket: Ticket,
): Promise<"open" | "none" | "unread"> {
  let pr: Awaited<ReturnType<WorkTracker["getLatestPullRequest"]>>;
  try {
    pr = await tracker.getLatestPullRequest(projectId, ticket.id);
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "ERROR",
        message: "autopilot couldn't read the ticket's PR",
        component: "autopilot",
        projectId,
        ticket: ticket.key,
        error: String(err),
      }),
    );
    return "unread";
  }
  if (pr?.state !== "open") return "none";
  await tracker.updateTicket(
    projectId,
    ticket.id,
    { fields: { needsAttention: false, needsYouReason: null } },
    "system",
  );
  return "open";
}
