// The advice for a flagged ticket (AI-1398): a failed task's words come from `failed-tasks.ts`,
// a system flag's from its cause's advice and kind.
import type { SystemNeedsYouReason } from "@andy/contracts";
import { type AdviceTicket, withHeld } from "../needs-you-held";
import { FIX_CAP_SPENT_STEP, spentFixCap } from "../fresh-build-marks";
import { CAUSE_ADVICE } from "../needs-you-advice";
import { CAUSE_RULES } from "./cause-rules";
import { failedTaskAdvice, verifyRunOf } from "./failed-tasks";
import { startRefusalOf, systemLink } from "./platform";
import { LEGACY_PLAN_CAUSES } from "./questions";
import type { NeedsYouAdvice } from "./types";

/**
 * The advice for a flagged ticket; null when it isn't flagged or nothing explains it. A flagged
 * ticket in Verifying with no stored reason (flagged by hand, or before ADR-0189) gets the
 * Verifying next step and Move to Done, without claiming how long it has waited.
 */
export function needsYouAdvice(ticket: AdviceTicket): NeedsYouAdvice | null {
  if (!ticket.needsAttention) return null;
  const r = ticket.needsYouReason;
  const epic = ticket.type === "epic";
  if (!r) {
    if (ticket.stage !== "verifying") return null;
    return {
      ...systemAdvice({ kind: "system", cause: "verifying_stuck", note: "", at: "" }, epic),
      headline: "Flagged for you while in Post-deploy check",
    };
  }
  if (r.kind === "system") return withHeld(systemAdvice(r, epic), ticket);
  return failedTaskAdvice(r, epic);
}

function systemAdvice(
  r: Omit<SystemNeedsYouReason, "note"> & { note: string },
  epic: boolean,
): NeedsYouAdvice {
  const words = CAUSE_ADVICE[r.cause];
  const refusal = startRefusalOf(r);
  return {
    kind: "system",
    cause: r.cause,
    platform: false,
    failure: null,
    headline: words.headline,
    // AI-899: the stored note of a removed step repeats its old ask ("A plan waits…").
    reason: LEGACY_PLAN_CAUSES.has(r.cause) ? "" : r.note,
    nextStep:
      refusal.nextStep ?? (spentFixCap(r.cause, r.note) ? FIX_CAP_SPENT_STEP : words.nextStep),
    move: CAUSE_RULES[r.cause].action.kind === "move" ? "done" : null,
    step: r.run?.step ?? null,
    // verify_failed: its report is the post-deploy check's page (AI-533).
    runId: r.run?.id ?? verifyRunOf(r),
    logUrl: systemLink(r),
    epic,
    held: [],
    heldOnly: false,
    start: refusal.start,
    startCode: r.startCode ?? null,
  };
}

/** "The build task failed: <reason>": the advice on one line (status line, inbox row). */
export function adviceLine(advice: NeedsYouAdvice): string {
  // A system note repeats its headline in longer words: the headline alone reads cleaner.
  if (advice.kind === "system") return advice.headline;
  return advice.reason ? `${advice.headline}: ${advice.reason}` : advice.headline;
}
