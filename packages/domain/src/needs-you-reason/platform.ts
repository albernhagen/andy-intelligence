// Platform problems (AI-1398): a red main or a failed deploy, a platform fix and its restart, and
// a task that couldn't start. Their rules, links and the words a platform failure shares.
import type { NeedsYouCause, StartFailure, SystemNeedsYouReason } from "@andy/contracts";
import {
  START_CODE_RULES,
  START_REFUSAL_RULES,
  startFailureOf,
  startStepOf,
} from "../start-refusal";
import type { CauseRules, NeedsYouAction, NeedsYouAdvice } from "./types";

/** What the platform failure's button does (AI-952), after the words on why a restart won't help. */
export const PLATFORM_FIX_STEP =
  "Have the platform fix it files a fix ticket that an agent builds; this ticket goes on when the fix is Done.";

/** The platform failure's one action (AI-952): a restart repeats, so the platform gets fixed. */
export const PLATFORM_FIX_LABEL = "Have the platform fix it";

/** A deploy workflow run's page, as a deploy_failed note names it (AI-659). */
const DEPLOY_RUN =
  /\bhttps:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/actions\/runs\/[0-9]{1,20}(?![0-9A-Za-z/])/;

/** The failed deploy's run a deploy_failed note names (AI-659), or null (notes from before it). */
export function deployRunOf(note: string): string | null {
  return DEPLOY_RUN.exec(note)?.[0] ?? null;
}

/** A system flag's link: only a deploy_failed note's run page (AI-659). */
export const systemLink = (r: Pick<SystemNeedsYouReason, "cause" | "note">) =>
  r.cause === "deploy_failed" ? deployRunOf(r.note) : null;

/** The deploy_failed box's link to the failed deploy's run (AI-659). */
export const DEPLOY_RUN_LINK_LABEL = "Open the deploy run";

/** The rule for a `start_failed` flag's stored error code, when its refusal was none of the five. */
function startCodeRule(r: {
  cause: NeedsYouCause;
  start?: StartFailure | null | undefined;
  startCode?: string | null | undefined;
}) {
  if (r.cause !== "start_failed" || r.start || !r.startCode) return null;
  return START_CODE_RULES[r.startCode] ?? null;
}

/**
 * A `start_failed` flag's refusal (AI-868) and its next step: the stored refusal's, else the
 * stored error code's (AI-660); null for any other cause, or one neither settles.
 */
export function startRefusalOf(r: Omit<SystemNeedsYouReason, "note"> & { note: string }): {
  start: StartFailure | null;
  nextStep: string | null;
} {
  const start = startFailureOf(r);
  const nextStep = start
    ? START_REFUSAL_RULES[start.refusedBy].nextStep
    : (startCodeRule(r)?.nextStep ?? null);
  return { start, nextStep };
}

/**
 * What refused a start decides what settles it (AI-868); the stored error code of any other
 * refusal picks its action, never model settings (AI-660). Null: not a refusal either settles.
 */
export function startRefusalAction(
  advice: NeedsYouAdvice & { cause: NeedsYouCause },
): NeedsYouAction | null {
  if (advice.start) return START_REFUSAL_RULES[advice.start.refusedBy].action(advice.start.step);
  const byCode = startCodeRule({
    cause: advice.cause,
    startCode: advice.startCode,
    start: advice.start,
  });
  return byCode ? byCode.action(startStepOf(advice.reason)) : null;
}

/** Platform problems' rules (AI-656): see `CAUSE_RULES`. */
export const PLATFORM_RULES = {
  deploy_failed: {
    action: { kind: "start", step: "build", label: "Start a fix build" },
    restart: "may_repeat",
    group: "failed",
  },
  // AI-726: the fix's own build carries what settles it, like a red main's.
  deploy_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "critical",
  },
  main_red_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "critical",
  },
  // AI-654: the fix's own build carries what settles it.
  // AI-1460: one several tickets wait on is "Blocking all work" instead (`haltingCauseOf`).
  platform_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "platform",
  },
  // The platform fix landed; the build failed to restart for the reason in the note.
  platform_restart: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "may_repeat",
    group: "platform",
  },
  // A broken route fails every start until the routing or the ticket's pin changes. AI-868: a
  // flag's stored refusal picks its own action (`START_REFUSAL_RULES`); this is the fallback.
  start_failed: {
    action: { kind: "settings", label: "Open model settings", section: "models" },
    restart: "repeats",
    group: "failed",
  },
} satisfies CauseRules;
