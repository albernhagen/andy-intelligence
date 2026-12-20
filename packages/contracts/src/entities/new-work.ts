import { z } from "zod";

/**
 * Drafting new work (AI-916; tickets only since AI-1005): Andy describes what he wants once, in
 * the New dialog or MCP `sort_new_work`; one capped chat turn drafts the ticket's title and
 * description. Nothing is created: the dialog shows the draft in the ticket form. Epics come from
 * Plan this change on the Product page. With chat off or failed, the draft is his own text and
 * says why, so New never blocks on Claude. Model text is untrusted.
 */

export const NEW_WORK_LIMITS = {
  /** Andy's description. */
  text: 8_000,
  /** A drafted title. */
  title: 120,
  /** A ticket description: as long as the description it came from, so a fallback drops nothing. */
  body: 8_000,
  /** The fallback's one-line reason. */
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

/** The sort tool's input, checked: the fields the ticket form starts from. */
export const NewWorkDraft = z.object({
  title: z.string().trim().min(1).max(L.title),
  /** The ticket's description (markdown). */
  body: z.string().trim().max(L.body),
});
export type NewWorkDraft = z.infer<typeof NewWorkDraft>;

/**
 * The answer: Claude's draft (`by: "claude"`, `reason` null), or the fallback ticket
 * (`by: "fallback"`) with `reason` saying why Claude didn't draft it. `runId`: the chat run, when
 * one ran.
 */
export const NewWorkSort = NewWorkDraft.extend({
  by: z.enum(["claude", "fallback"]),
  reason: z.string().max(L.reason).nullable(),
  runId: z.string().min(1).nullable(),
});
export type NewWorkSort = z.infer<typeof NewWorkSort>;
