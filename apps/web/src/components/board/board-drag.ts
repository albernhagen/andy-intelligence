import { useEffect, useRef } from "react";
import type { Stage, BoardTicket } from "@andy/contracts";
import {
  furthestAlongFirst,
  isRefining,
  isUrgent,
  shownStage,
  type ShownStage,
} from "@andy/domain";
import { IDEAS_ZONE, UP_NEXT_ZONE } from "@/lib/board";
import { sameGroup } from "@/lib/board-groups";
import { ideaGroupKey } from "@/lib/idea-groups";

/**
 * How the board's lanes place and drop cards: columns, refused drops and the drop-click guard.
 * Split from `BoardPage.tsx` (AI-1099).
 */

/** Space picks a card up and drops it; Enter stays free to open the ticket link. */
export const KEYBOARD_CODES = { start: ["Space"], cancel: ["Escape"], end: ["Space"] };

/** A read's rows by ticket key; nothing read yet is an empty map. */
export function byTicketKey<T extends { ticketKey: string }>(rows: readonly T[] | undefined) {
  return new Map((rows ?? []).map((r) => [r.ticketKey, r]));
}

/** The Up next place a dropped card shows until the API answers ("9999999999": the end). */
export function pendingUpNextRank(
  ticket: BoardTicket,
  to: Stage,
  plan: { upNext: boolean; rank: string | null } | null,
): string | null {
  if (plan) return plan.upNext ? (plan.rank ?? "9999999999") : null;
  return to === "backlog" ? ticket.upNextRank : null;
}

/**
 * Drops that change nothing (AI-86, AI-400): grouped, a card dropped on a card under another
 * epic's header in the same column; in Ideas, on a card in another milestone or epic group; and
 * sorted by score, on a Ready card, whose place isn't its queue place; in Up next or Ready, across
 * the line between urgent cards and the rest (AI-1150: the urgent mark sets that order, not rank).
 * Moving between epics isn't a drag.
 */
export function dropIsRefused(
  ticket: BoardTicket,
  overCard: BoardTicket,
  ctx: {
    grouped: boolean;
    sortedByScore: boolean;
    all: readonly BoardTicket[];
    allById: Parameters<typeof sameGroup>[2];
    milestoneList: Parameters<typeof ideaGroupKey>[2];
  },
): boolean {
  const sameColumn = columnOf(overCard) === columnOf(ticket);
  if (ctx.grouped && sameColumn && !sameGroup(ticket, overCard, ctx.allById)) return true;
  if (urgencySplits(ticket) && urgencySplits(overCard) && isUrgent(ticket) !== isUrgent(overCard))
    return true;
  const bothIdeas = columnOf(ticket) === "ideas" && columnOf(overCard) === "ideas";
  if (
    bothIdeas &&
    ideaGroupKey(ticket, ctx.all, ctx.milestoneList) !==
      ideaGroupKey(overCard, ctx.all, ctx.milestoneList)
  )
    return true;
  return ctx.sortedByScore && overCard.stage === "ready";
}

/** Whether a card sits in a part of the board that lists urgent cards first: Up next or Ready. */
function urgencySplits(t: BoardTicket): boolean {
  return t.stage === "ready" || columnOf(t) === "up_next";
}

/**
 * The cards a drop plans its new rank against (AI-1150): in Up next and Ready only those on the
 * dragged card's side of the urgent line, so its neighbours' ranks are in order.
 */
export function sameUrgency<T extends BoardTicket>(cards: readonly T[], ticket: BoardTicket): T[] {
  return cards.filter((t) => isUrgent(t) === isUrgent(ticket));
}

/** Each column's drop target: Ideas and Up next keep their Backlog zones (ADR-0075). */
export const COLUMN_DROP_IDS: Record<ShownStage, string> = {
  ideas: IDEAS_ZONE,
  up_next: UP_NEXT_ZONE,
  working: "working",
  done: "done",
  cancelled: "cancelled",
};

/** The column a card shows in (AI-910): a Backlog ticket refine runs on now is Working. */
export function columnOf(t: BoardTicket): ShownStage {
  return shownStage({
    stage: t.stage,
    upNextRank: t.upNextRank,
    refining: t.stage === "backlog" && isRefining(t.summary.run),
  });
}

/**
 * Working's cards (AI-910): furthest along first (post-deploy check, review, building, Ready,
 * refining), each sub-step in its own order; Ready keeps the queue's order (or the score sort).
 */
export function workingCards(
  lanes: Record<Stage, BoardTicket[]>,
  ready: readonly BoardTicket[],
): BoardTicket[] {
  const refining = lanes.backlog.filter((t) => columnOf(t) === "working");
  const bySubStep = {
    refining,
    ready,
    building: lanes.in_progress,
    in_review: lanes.ready_for_review,
    post_deploy_check: lanes.verifying,
  };
  return furthestAlongFirst(bySubStep);
}

/**
 * A mouse or touch drag ends with a click on the card's link (AI-25). dnd-kit stops that click's
 * propagation at the document, so a React onClick never sees it and the browser follows the
 * href. A capture listener on window runs before dnd-kit's and cancels the click's default;
 * TanStack's Link skips navigation for a default-prevented click too. The flag lasts until that
 * click or the next pointer press, not a timer. Returns the function that arms it.
 */
export function useDropClickSuppression() {
  const armed = useRef(false);
  useEffect(() => {
    function onClick(e: globalThis.MouseEvent) {
      if (!armed.current) return;
      armed.current = false;
      // detail 0 is Enter on the link (a touch drop leaves no click behind): let it open.
      if (e.detail > 0) e.preventDefault();
    }
    function disarm() {
      armed.current = false;
    }
    window.addEventListener("click", onClick, true);
    window.addEventListener("pointerdown", disarm, true);
    return () => {
      window.removeEventListener("click", onClick, true);
      window.removeEventListener("pointerdown", disarm, true);
    };
  }, []);
  return () => (armed.current = true);
}
