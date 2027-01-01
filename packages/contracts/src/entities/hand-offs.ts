import { z } from "zod";
import {
  ChoiceEffect,
  DRAFT_QUESTION_LIMITS,
  QUESTION_FORMAT_LIMITS,
  questionLine,
} from "./question-format";
import { TicketKey } from "./ticket";

/**
 * Hand-off steps a build reports in its result (AI-989): work left over after its run that it
 * couldn't do there, as data instead of prose in the summary. Each step says whether only Andy can
 * do it (merge a PR only he merges, a credential only he holds) or whether the platform can (run a
 * check, add a CI step). The control plane files a follow-up ticket per step (`runs/hand-offs.ts`).
 *
 * Untrusted agent text: a step is stored as ticket text only, never run as a command.
 */

/**
 * Caps (ADR-0028): one step and its reason each fit a line or two; a result keeps `max` steps,
 * and a step names at most `waitsOn` tickets it waits for.
 */
export const HAND_OFF_LIMITS = { step: 300, why: 300, max: 10, waitsOn: 3 } as const;

const capped = (max: number) => z.string().trim().min(1).max(max);

/**
 * AI-1221: a hand-off that is a decision only Andy makes, asked as a real question instead of a
 * step to tick off. Each option says what it does to the follow-up ticket: `build` sends it to Up
 * next, `close` moves it to Done. `recommendation` is null when the build can't pick one; the
 * question then waits for Andy and Take recommended leaves it out. Untrusted agent text, every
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
  /**
   * AI-1286: ticket keys in the build's project the step can't be done before (a deploy, a
   * resource another ticket makes). Only on `onlyAndy` steps that aren't decisions: the step is
   * filed blocked by them and stays out of Needs you until they are Done.
   */
  waitsOn: z.array(TicketKey).max(HAND_OFF_LIMITS.waitsOn).optional(),
  /**
   * AI-1511: true when the step only tries or looks at something that already works, so nothing
   * waits for it; the inbox lists a project's in one row. Only on `onlyAndy` steps that aren't
   * decisions. Absent: the step may be needed (a secret, a grant), so it keeps its own row.
   */
  check: z.literal(true).optional(),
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
 * `waitsOn` (AI-1286) is kept only on an `onlyAndy` step without a decision: well-formed ticket
 * keys, upper-cased, repeats dropped, at most `HAND_OFF_LIMITS.waitsOn`; anything else is ignored.
 * `check` (AI-1511) is kept on the same steps, and only when it is `true`.
 */
export function handOffsOf(value: unknown): HandOff[] {
  if (!Array.isArray(value)) return [];
  const out: HandOff[] = [];
  const seen = new Set<string>();
  for (const item of value.slice(0, 50)) {
    if (out.length >= HAND_OFF_LIMITS.max) break;
    if (typeof item !== "object" || item === null) continue;
    const { step, onlyAndy, why, decision, waitsOn, check } = item as {
      step?: unknown;
      onlyAndy?: unknown;
      why?: unknown;
      decision?: unknown;
      waitsOn?: unknown;
      check?: unknown;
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
    out.push({
      step: line,
      onlyAndy,
      why: reason,
      ...andyParts(onlyAndy, decision, waitsOn, check),
    });
  }
  return out;
}

/**
 * The parts only an `onlyAndy` step keeps: a decision that passes whole, else the tickets it
 * waits for (a decision is asked at once, so it never waits) and whether it is a hand check.
 */
function andyParts(
  onlyAndy: boolean,
  decision: unknown,
  waitsOn: unknown,
  check: unknown,
): Pick<HandOff, "decision" | "waitsOn" | "check"> {
  if (!onlyAndy) return {};
  const asked = HandOffDecision.safeParse(decision);
  if (asked.success) return { decision: asked.data };
  const waits = keysOf(waitsOn);
  return {
    ...(waits.length > 0 ? { waitsOn: waits } : {}),
    ...(check === true ? { check } : {}),
  };
}

/** Well-formed ticket keys in a `waitsOn` value, upper-cased, once each, capped. */
function keysOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const keys = new Set<string>();
  for (const item of value.slice(0, 20)) {
    if (keys.size >= HAND_OFF_LIMITS.waitsOn) break;
    if (typeof item !== "string") continue;
    const key = item.trim().toUpperCase();
    if (TicketKey.safeParse(key).success) keys.add(key);
  }
  return [...keys];
}

/**
 * The `handOffs` field of the build result schema: read with `handOffsOf`, so an absent value is
 * an empty list and a long step is cut, never a rejected result.
 */
export const ResultHandOffs = z.unknown().transform(handOffsOf).default([]);

/**
 * AI-1557: what kind of check a build couldn't run. `command`: a command that failed to start or
 * finish in the sandbox. The other three need something the sandbox never has, whatever the words
 * of the check: a browser, a live outside source, a store emulator.
 */
export const UnrunCheckKind = z.enum(["command", "browser", "live_source", "emulator"]);
export type UnrunCheckKind = z.infer<typeof UnrunCheckKind>;

/** Caps (ADR-0028): a command is as long as a check's, a reason one or two lines, 10 per result. */
export const UNRUN_CHECK_LIMITS = { command: 200, reason: 300, max: 10 } as const;

/**
 * A check the build couldn't run (AI-1557, ADR-0785): reported apart from `handOffs`, since the
 * project's CI usually runs it. Untrusted agent text, never run.
 */
export const UnrunCheck = z.object({
  /** The command, or what it would have looked at, on one line. */
  command: z.string().min(1).max(UNRUN_CHECK_LIMITS.command),
  kind: UnrunCheckKind,
  /** Why the sandbox couldn't run it. */
  reason: z.string().max(UNRUN_CHECK_LIMITS.reason),
});
export type UnrunCheck = z.infer<typeof UnrunCheck>;

/**
 * The checks in a result's `unrunChecks` value, read leniently like `handOffsOf`, so they never
 * reject a result: text over its cap is cut, an entry without a command or a known kind is
 * dropped, repeats are kept once, at most `UNRUN_CHECK_LIMITS.max`. Anything but a list, or no
 * value (a result written before AI-1557), reads as none.
 */
export function unrunChecksOf(value: unknown): UnrunCheck[] {
  if (!Array.isArray(value)) return [];
  const out = new Map<string, UnrunCheck>();
  for (const item of value.slice(0, 50)) {
    if (out.size >= UNRUN_CHECK_LIMITS.max) break;
    if (typeof item !== "object" || item === null) continue;
    const { command, kind, reason } = item as Partial<Record<keyof UnrunCheck, unknown>>;
    const known = UnrunCheckKind.safeParse(kind);
    if (typeof command !== "string" || !known.success) continue;
    const line = oneLine(command.slice(0, 1000), UNRUN_CHECK_LIMITS.command);
    const id = `${known.data} ${line}`;
    if (line === "" || out.has(id)) continue;
    const why = typeof reason === "string" ? reason.slice(0, 2000) : "";
    out.set(id, {
      command: line,
      kind: known.data,
      reason: oneLine(why, UNRUN_CHECK_LIMITS.reason),
    });
  }
  return [...out.values()];
}

/** The `unrunChecks` field of the build result schema, read with `unrunChecksOf`. */
export const ResultUnrunChecks = z.unknown().transform(unrunChecksOf).default([]);
