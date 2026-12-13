import { z } from "zod";
import { MILESTONE_OUTCOME_MAX } from "./milestone";

/**
 * Sorting new work (AI-916): Andy describes what he wants once, in the New dialog or MCP
 * `sort_new_work`; one capped chat turn decides whether it is one ticket, an epic (several
 * tickets toward one outcome) or a milestone (several epics), and drafts the fields that kind's
 * form needs. Nothing is created: the dialog shows the decision with a one-click switch, then the
 * kind's own form and flow (refine, breakdown or interview). With chat off or failed, it falls
 * back to a ticket and says why, so New never blocks on Claude. Model text is untrusted.
 */

export const NewWorkKind = z.enum(["ticket", "epic", "milestone"]);
export type NewWorkKind = z.infer<typeof NewWorkKind>;

export const NEW_WORK_LIMITS = {
  /** Andy's description. */
  text: 8_000,
  /** A drafted title or milestone name. */
  title: 120,
  /** A ticket description: as long as the description it came from, so a fallback drops nothing. */
  body: 8_000,
  /** A drafted epic or milestone outcome. */
  outcome: MILESTONE_OUTCOME_MAX,
  /** The one-line reason for the kind. */
  reason: 200,
  /** One turn's output cap: a few short fields. */
  maxOutputTokens: 1_024,
  /** One turn's spend cap, micro-USD (10 cents). */
  maxMicroUsd: 100_000,
} as const;

const L = NEW_WORK_LIMITS;

/** `POST …/new/sort`: Andy's description of the work. */
export const NewWorkSortRequest = z.strictObject({
  text: z.string().trim().min(1).max(L.text),
});
export type NewWorkSortRequest = z.infer<typeof NewWorkSortRequest>;

/** The sort tool's input, checked: the kind and the fields its form starts from. */
export const NewWorkDraft = z.object({
  kind: NewWorkKind,
  title: z.string().trim().min(1).max(L.title),
  /** Ticket: its description (markdown). Epic and milestone: empty. */
  body: z.string().trim().max(L.body),
  /** Epic and milestone: what is true when it's done, one sentence. Ticket: empty. */
  outcome: z.string().trim().max(L.outcome),
  reason: z.string().trim().min(1).max(L.reason),
});
export type NewWorkDraft = z.infer<typeof NewWorkDraft>;

/**
 * The answer: Claude's draft (`by: "claude"`), or the fallback ticket (`by: "fallback"`) with
 * `reason` saying why Claude didn't sort it. `runId`: the chat run, when one ran.
 */
export const NewWorkSort = NewWorkDraft.extend({
  by: z.enum(["claude", "fallback"]),
  runId: z.string().min(1).nullable(),
});
export type NewWorkSort = z.infer<typeof NewWorkSort>;
