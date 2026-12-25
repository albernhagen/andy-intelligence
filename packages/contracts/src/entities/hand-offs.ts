import { z } from "zod";
import {
  ChoiceEffect,
  DRAFT_QUESTION_LIMITS,
  QUESTION_FORMAT_LIMITS,
  questionLine,
} from "./question-format";

/**
 * Hand-off steps a build reports in its result (AI-989): work left over after its run that it
 * couldn't do there, as data instead of prose in the summary. Each step says whether only Andy can
 * do it (merge a PR only he merges, a credential only he holds) or whether the platform can (run a
 * check, add a CI step). The control plane files a follow-up ticket per step (`runs/hand-offs.ts`).
 *
 * Untrusted agent text: a step is stored as ticket text only, never run as a command.
 */

/** Caps (ADR-0028): one step and its reason each fit a line or two; a result keeps `max` steps. */
export const HAND_OFF_LIMITS = { step: 300, why: 300, max: 10 } as const;

const capped = (max: number) => z.string().trim().min(1).max(max);

/**
 * AI-1221: a hand-off that is a decision only Andy makes, asked as a real question instead of a
 * step to tick off. Each option says what it does to the follow-up ticket: `build` sends it to Up
 * next, `close` moves it to Done. `recommendation` is null when the build can't pick one; the
 * question then waits for Andy and Apply recommended leaves it out. Untrusted agent text, every
 * field capped; a decision that breaks a rule is dropped whole (`handOffsOf`), so its step is
 * filed as a plain step for Andy, never cut into a different question.
 */
export const HandOffDecision = z
  .strictObject({
    question: questionLine(DRAFT_QUESTION_LIMITS.question),
    context: z.string().trim().max(QUESTION_FORMAT_LIMITS.context),
    options: z
      .array(
        z.strictObject({
          label: capped(QUESTION_FORMAT_LIMITS.label),
          consequence: capped(QUESTION_FORMAT_LIMITS.consequence),
          effect: ChoiceEffect,
        }),
      )
      .min(2)
      .max(DRAFT_QUESTION_LIMITS.options),
    recommendation: z
      .strictObject({
        answer: capped(QUESTION_FORMAT_LIMITS.label),
        reason: capped(QUESTION_FORMAT_LIMITS.reason),
      })
      .nullable(),
  })
  .refine((d) => new Set(d.options.map((o) => o.label)).size === d.options.length, {
    path: ["options"],
    message: "each option needs its own label",
  })
  .refine(
    (d) => d.recommendation === null || d.options.some((o) => o.label === d.recommendation?.answer),
    {
      path: ["recommendation", "answer"],
      message: "the recommended answer must equal one option's label",
    },
  );
export type HandOffDecision = z.infer<typeof HandOffDecision>;

export const HandOff = z.object({
  /** What has to be done, in plain words. */
  step: z.string().min(1).max(HAND_OFF_LIMITS.step),
  /** True when only Andy can do it; false when the platform can do it in a later task. */
  onlyAndy: z.boolean(),
  /** Why it was left over, and for `onlyAndy`, why only Andy can do it. */
  why: z.string().max(HAND_OFF_LIMITS.why),
  /** AI-1221: set when the step is a decision for Andy; only on `onlyAndy` steps. */
  decision: HandOffDecision.nullish(),
});
export type HandOff = z.infer<typeof HandOff>;

/** Whitespace collapsed to one line, cut to `max` with a marked end. */
function oneLine(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The hand-off steps in a result's `handOffs` value, read leniently so they never reject a
 * result: text over its cap is cut, entries without a step or a boolean `onlyAndy` are dropped
 * (a step whose owner is unclear is never guessed), repeats (same step, case ignored) kept once,
 * at most `HAND_OFF_LIMITS.max`. Anything that isn't a list, including an absent value on a result
 * written before AI-989, reads as no steps. A `decision` is kept only on an `onlyAndy` step and
 * only when it passes `HandOffDecision` whole (AI-1221); otherwise the step reads without one.
 */
export function handOffsOf(value: unknown): HandOff[] {
  if (!Array.isArray(value)) return [];
  const out: HandOff[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 50)) {
    if (out.length >= HAND_OFF_LIMITS.max) break;
    if (typeof item !== "object" || item === null) continue;
    const { step, onlyAndy, why, decision } = item as {
      step?: unknown;
      onlyAndy?: unknown;
      why?: unknown;
      decision?: unknown;
    };
    if (typeof step !== "string" || typeof onlyAndy !== "boolean") continue;
    const line = oneLine(step.slice(0, 4 * HAND_OFF_LIMITS.step), HAND_OFF_LIMITS.step);
    if (line === "") continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const reason =
      typeof why === "string"
        ? oneLine(why.slice(0, 4 * HAND_OFF_LIMITS.why), HAND_OFF_LIMITS.why)
        : "";
    const asked = onlyAndy ? HandOffDecision.safeParse(decision) : null;
    out.push({
      step: line,
      onlyAndy,
      why: reason,
      ...(asked?.success ? { decision: asked.data } : {}),
    });
  }
  return out;
}

/**
 * The `handOffs` field of the build result schema: read with `handOffsOf`, so an absent value is
 * an empty list and a long step is cut, never a rejected result.
 */
export const ResultHandOffs = z.unknown().transform(handOffsOf).default([]);
