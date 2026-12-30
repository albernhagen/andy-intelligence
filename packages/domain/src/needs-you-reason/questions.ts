// Questions and plans (AI-1398): open questions, a ticket refine can't make Ready, a blocker
// cycle, a lowered Tolerance, and the flags of the removed plan approval.
import type { NeedsYouCause, SystemNeedsYouReason } from "@andy/contracts";
import { heldAction } from "../needs-you-held";
import { systemReasonOf } from "./flags";
import type { CauseRules, NeedsYouAction, NeedsYouAdvice } from "./types";

/**
 * Flags of the removed plan approval (AI-769, ADR-0285). Nothing makes them any more; one left
 * stored is cleared and its build queued without Andy (AI-899, ADR-0298).
 */
export const LEGACY_PLAN_CAUSES: ReadonlySet<NeedsYouCause> = new Set([
  "plan_review",
  "plan_rejected",
]);

/**
 * The flag fields for "open questions or held gaps wait" (ADR-0189): flagged with the questions
 * as the reason, or cleared.
 */
export function questionsFlag(
  waiting: boolean,
  at: Date,
): { needsAttention: true; needsYouReason: SystemNeedsYouReason } | { needsAttention: false } {
  return waiting
    ? { needsAttention: true, needsYouReason: questionsReason(at) }
    : { needsAttention: false };
}

/** The reason open questions leave: the questions are the ask. */
export function questionsReason(at: Date): SystemNeedsYouReason {
  return systemReasonOf("questions", "Questions wait for your answer.", at);
}

/**
 * A `refine_chat` cause's action. AI-1000: the chat can't settle a held question; accepting its
 * recommendation does. An epic has no Refine with Claude chat: its fields are edited on its page.
 */
export function refineChatAction(
  advice: NeedsYouAdvice,
  rule: { kind: "refine_chat"; label: string },
): NeedsYouAction {
  return (
    heldAction(advice) ??
    (advice.epic ? { kind: "fields", label: "Fill the missing fields" } : rule)
  );
}

/** Questions' and plans' rules (AI-656): see `CAUSE_RULES`. */
export const QUESTION_RULES = {
  // AI-848: editing one ticket's Blocked by breaks the cycle; the next build pass that reads
  // the flagged ticket (a cycle ticket, or one of its epic's, still in Ready) clears the flag.
  blocker_cycle: {
    action: { kind: "fields", label: "Open the ticket" },
    restart: "none",
    group: "decide",
  },
  // Refine said it has nothing more to ask: another refine run learns nothing new.
  not_ready: {
    action: { kind: "refine_chat", label: "Refine with Claude" },
    restart: "repeats",
    group: "decide",
  },
  plan_rejected: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
  },
  plan_review: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
  },
  questions: { action: { kind: "ask" }, restart: "none", group: "decide" },
  // Three refine runs already ran: talk it through instead of a fourth blind run.
  refine_cap: {
    action: { kind: "refine_chat", label: "Refine with Claude" },
    restart: "repeats",
    group: "decide",
  },
  // AI-1069: a weekly outcome number crossed its line and the Tolerance dropped; Restore sets it
  // back. Only Andy's press loosens a Tolerance: Autopilot never presses it.
  tolerance_lowered: {
    action: { kind: "restore_tolerance", label: "Restore tolerance" },
    restart: "none",
    group: "decide",
  },
} satisfies CauseRules;
