import type { RunFailure, Ticket } from "@andy/contracts";
import { PROTECTED_PATH, isWorkflowsRefusalFailure } from "./failure-cause";
import { capWords, checkDor, type DorInput, heldGaps } from "./dor";
import type { NeedsYouAction, NeedsYouAdvice } from "./needs-you-reason";

/**
 * A not_ready ticket's held questions in its Needs-you advice (AI-1000). A held question is a gap
 * a question cap turned into an assumption (AI-75); only accepting or asking settles it, so the
 * refine chat is a dead end when held questions are all the Ready checklist misses.
 */

/** A held question as the Needs-you box shows it (AI-1000). Untrusted agent text. */
export interface HeldAsk {
  /** The assumption's id: MCP `accept_assumption` / `promote_assumption`. */
  id: string;
  question: string;
  /** What accepting keeps: the recommended answer, else the assumption itself. */
  recommendation: string;
}

/** What `needsYouAdvice` reads of a ticket; the Ready fields only to tell held-only gaps apart. */
export type AdviceTicket = Pick<Ticket, "needsAttention" | "needsYouReason"> &
  Partial<Pick<Ticket, "stage" | "type" | "refineAssumptions">> &
  Partial<DorInput>;

/** The Ready fields `checkDor` reads; all present means the held-only test can be trusted. */
const hasDorFields = (t: AdviceTicket): t is AdviceTicket & DorInput =>
  t.type !== undefined &&
  t.body !== undefined &&
  t.acceptanceCriteria !== undefined &&
  t.size !== undefined &&
  t.sizeReason !== undefined;

/**
 * A not_ready flag whose ticket holds questions (AI-1000): the box names them, and when they are
 * all the Ready checklist misses it points at accepting the recommendation, not at the refine
 * chat, which never settles a held question.
 */
export function withHeld(advice: NeedsYouAdvice, ticket: AdviceTicket): NeedsYouAdvice {
  if (advice.cause !== "not_ready") return advice;
  const gaps = heldGaps(ticket);
  const held: HeldAsk[] = gaps.map((a) => ({
    id: a.id,
    question: a.question,
    recommendation: a.recommendation?.answer ?? a.text,
  }));
  if (held.length === 0) return advice;
  // A promoted gap is an open question: Accept alone wouldn't make the ticket Ready. (Other open
  // questions flag the ticket `questions`, not not_ready.)
  const asked = (ticket.refineAssumptions ?? []).filter((a) => a.status === "promoted").length;
  const others = hasDorFields(ticket)
    ? checkDor({ ...ticket, refineAssumptions: [] }, asked).missing.length
    : 1;
  const one = held.length === 1;
  // ADR-0087, AI-1008: the box, not the status line, names the cap that holds them.
  const cap = ` Held by ${capWords(gaps)}: ${one ? "it is" : "each is"} asked when the cap allows.`;
  if (others > 0) {
    return {
      ...advice,
      held,
      nextStep: `${advice.nextStep} ${one ? "The held question below also needs" : `The ${held.length} held questions below also need`} accepting or asking: the chat doesn't settle ${one ? "it" : "them"}.${cap}`,
    };
  }
  return {
    ...advice,
    held,
    heldOnly: true,
    headline: one
      ? "A held question keeps it out of Ready"
      : `${held.length} held questions keep it out of Ready`,
    nextStep: `Accept the recommended answer, or have it asked as a question. Refining in chat won't settle it.${cap}`,
  };
}

/** Accept the first held question's recommendation, when held questions are all it misses. */
export function heldAction(advice: NeedsYouAdvice): NeedsYouAction | null {
  const first = advice.heldOnly ? advice.held[0] : undefined;
  if (!first) return null;
  return { kind: "accept_assumption", label: "Accept the recommendation", assumptionId: first.id };
}

/** AI-1003: the refusal names a protected path, so a restart repeats it. */
export const refusedPath = (a: NeedsYouAdvice): boolean =>
  PROTECTED_PATH.test(a.failure?.evidence ?? "");

/**
 * AI-1496: the next step after a push refused for the missing workflows permission. Nobody can
 * start a fix or an update from main by hand, so those two name what happens instead.
 */
export function workflowsAcceptStep(step: string): string {
  const then =
    step === "sync"
      ? "An update from main is then tried again on its own, once a day."
      : step === "fix"
        ? "Then finish the fix on the PR."
        : `Then start the ${step} task again.`;
  return `Accept the GitHub App's workflows permission on its installation page (the task log has the link). ${then}`;
}

/** The next step for a rejected result; a protected-path refusal is the ticket's to change. */
export function rejStep(
  step: string,
  failure?: Pick<RunFailure, "cause" | "evidence"> | null,
): string {
  if (isWorkflowsRefusalFailure(failure)) return workflowsAcceptStep(step);
  return PROTECTED_PATH.test(failure?.evidence ?? "")
    ? `Leave the protected path out of the change, or split it into a ticket Andy builds; starting the ${step} task again repeats the refusal.`
    : `Check the task log, then start the ${step} task again.`;
}
