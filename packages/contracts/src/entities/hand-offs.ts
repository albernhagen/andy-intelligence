import { z } from "zod";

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

export const HandOff = z.object({
  /** What has to be done, in plain words. */
  step: z.string().min(1).max(HAND_OFF_LIMITS.step),
  /** True when only Andy can do it; false when the platform can do it in a later task. */
  onlyAndy: z.boolean(),
  /** Why it was left over, and for `onlyAndy`, why only Andy can do it. */
  why: z.string().max(HAND_OFF_LIMITS.why),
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
 * written before AI-989, reads as no steps.
 */
export function handOffsOf(value: unknown): HandOff[] {
  if (!Array.isArray(value)) return [];
  const out: HandOff[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 50)) {
    if (out.length >= HAND_OFF_LIMITS.max) break;
    if (typeof item !== "object" || item === null) continue;
    const { step, onlyAndy, why } = item as { step?: unknown; onlyAndy?: unknown; why?: unknown };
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
    out.push({ step: line, onlyAndy, why: reason });
  }
  return out;
}

/**
 * The `handOffs` field of the build result schema: read with `handOffsOf`, so an absent value is
 * an empty list and a long step is cut, never a rejected result.
 */
export const ResultHandOffs = z.unknown().transform(handOffsOf).default([]);
