import type { Run, StartFailure, StartRefusal, SystemNeedsYouReason } from "@andy/contracts";
import { BuildsOff, DomainError, NoRoute } from "./errors";
import type { NeedsYouAction, RestartHelps } from "./needs-you-reason";
import { DISPATCH_FAILED_TEXT, RUN_START_FAILED_TEXT } from "./runs/shared";

/**
 * Why a task couldn't start (AI-868, ADR-0355): the `start_failed` flag stores what refused it,
 * so its Needs-you action fits (model settings, the ticket's pin, a start again, the builds
 * switch) and Autopilot starts it once when that cause clears.
 */

/** Refusal codes of a cap on agent tasks or spend: it frees with time. */
const CAP_CODES: ReadonlySet<DomainError["code"]> = new Set<DomainError["code"]>([
  "run_limit",
  "spend_cap",
  "quota_reserve",
  "reservation_limit",
  "rate_limited",
]);

/** What refused a start, from its error; null when it is none of the five (stored without one). */
export function startRefusalOf(err: unknown): StartRefusal | null {
  if (err instanceof NoRoute) return err.modelPin ? "model_pin" : "routing";
  if (err instanceof BuildsOff) return "builds_off";
  if (!(err instanceof DomainError)) return null;
  if (err.code === "dispatch_failed") return "dispatch";
  return CAP_CODES.has(err.code) ? "cap" : null;
}

/**
 * A `start_failed` flag's refusal and step (null for any other flag, and for one written since
 * AI-868 whose refusal was none of the five). A flag stored before AI-868 has none: its note
 * decides, as Autopilot read it before (a dispatch refusal, else routing), and the step is the one
 * its first clause names ("Refine couldn't start: …").
 */
export function startFailureOf(
  r: Pick<SystemNeedsYouReason, "cause" | "note" | "start" | "startRecorded">,
): StartFailure | null {
  if (r.cause !== "start_failed") return null;
  if (r.start) return r.start;
  if (r.startRecorded) return null;
  return {
    refusedBy: r.note.includes(DISPATCH_FAILED_TEXT) ? "dispatch" : "routing",
    step: startStepOf(r.note),
  };
}

/** The step a start_failed note is about: its first clause names it ("Refine couldn't start: …"). */
export function startStepOf(note: string): StartFailure["step"] {
  return /\brefine\b/i.test(note.split(":")[0] ?? "") ? "refine" : "build";
}

/**
 * Whether a dispatch refusal is the ticket's first in a row for this step (AI-931): GitHub 5xx
 * and the like pass, so the next dispatch pass tries once more before the ticket is flagged.
 * `runs` are the ticket's runs, newest first, with the one that just failed among them.
 */
export function firstDispatchFailure(
  runs: readonly Pick<Run, "step" | "error" | "executor">[],
  step: StartFailure["step"],
): boolean {
  let failures = 0;
  for (const r of runs) {
    if (r.step !== step) continue;
    if (r.executor !== null || !r.error?.startsWith(RUN_START_FAILED_TEXT)) break;
    failures++;
  }
  return failures <= 1;
}

/** How each refusal is settled: its one action, whether a start again helps, what to do. */
export interface StartRefusalRule {
  action: (step: StartFailure["step"]) => NeedsYouAction;
  restart: RestartHelps;
  nextStep: string;
}

const startAgain = (step: StartFailure["step"]): NeedsYouAction => ({
  kind: "start",
  step,
  label: `Start ${step} task again`,
});

export const START_REFUSAL_RULES: Record<StartRefusal, StartRefusalRule> = {
  // A broken route fails every start until the routing changes.
  routing: {
    action: () => ({ kind: "settings", label: "Open model settings", section: "models" }),
    restart: "repeats",
    nextStep:
      "Fix the project's model settings so a route of its tier can run. Autopilot then starts it once, or start it from the ticket.",
  },
  model_pin: {
    action: () => ({ kind: "fields", label: "Change the model pin" }),
    restart: "repeats",
    nextStep:
      "Change or clear the ticket's model pin, or allow its route in the model settings. Autopilot then starts it once, or start it from the ticket.",
  },
  // Andy's own start isn't capped per ticket, and waits for a free slot (ADR-0298).
  cap: {
    action: startAgain,
    restart: "may_repeat",
    nextStep:
      "A cap refused it (a full agent task slot, the spend cap or the quota reserve). Start it again: your own start waits for a free slot. Or Autopilot tries once after an hour.",
  },
  builds_off: {
    action: () => ({ kind: "settings", label: "Turn on builds", section: "automation" }),
    restart: "repeats",
    nextStep:
      "Turn on the project's builds in its settings. Autopilot then starts it once, or start it from the ticket.",
  },
  dispatch: {
    action: startAgain,
    restart: "may_repeat",
    nextStep:
      "Starting the agent task failed: GitHub refused it (often its hourly API limit) or the platform hit an error. Start it again, or Autopilot tries once after an hour.",
  },
};

/**
 * AI-660: the action for a start refused by an error none of the five covers, by its
 * `DomainError` code. Every code a start can throw has one, so the box never sends Andy to model
 * settings for an error the routing didn't cause (the test lists the codes).
 */
export const START_CODE_RULES: Record<string, Pick<StartRefusalRule, "action" | "nextStep">> = {};

const startCodeRule = (
  codes: readonly string[],
  action: StartRefusalRule["action"],
  nextStep: string,
): void => {
  for (const code of codes) START_CODE_RULES[code] = { action, nextStep };
};

startCodeRule(
  ["dor_not_met", "invalid_step", "invalid_field", "not_refinable", "not_acceptable"],
  () => ({ kind: "refine_chat", label: "Refine with Claude" }),
  "The ticket isn't ready to run: finish it in Refine with Claude (the Ready checklist, the ticket's fields), then start it again.",
);
startCodeRule(
  ["not_buildable", "invalid_transition", "forbidden"],
  () => ({ kind: "fields", label: "Open the ticket's fields" }),
  "The ticket can't be built as it stands (a blocker not Done, assigned to you, cancelled, or builds off). Fix what the note names on the ticket, then start it again.",
);
startCodeRule(
  ["paused", "invalid_repo", "executor_unavailable", "code_host_unavailable"],
  () => ({ kind: "settings", label: "Open automation settings", section: "automation" }),
  "The project's worker switch, repo or GitHub link refused it. Fix it in the project's automation settings, then start it again.",
);
startCodeRule(
  ["no_route"],
  () => ({ kind: "settings", label: "Open model settings", section: "models" }),
  START_REFUSAL_RULES.routing.nextStep,
);
startCodeRule(
  [
    "run_limit",
    "spend_cap",
    "quota_reserve",
    "reservation_limit",
    "rate_limited",
    "dispatch_failed",
  ],
  startAgain,
  START_REFUSAL_RULES.cap.nextStep,
);

/**
 * What the platform's own failed restart stores (AI-1465). An error no rule covers (a store or
 * tracker outage) is stored as `dispatch`, so it keeps a start again and Autopilot's one retry.
 */
export function restartRefusal(
  err: unknown,
  step: StartFailure["step"],
): { start?: StartFailure; code?: string } {
  const code = err instanceof DomainError ? err.code : undefined;
  const refusedBy = startRefusalOf(err) ?? (code && START_CODE_RULES[code] ? null : "dispatch");
  return {
    ...(refusedBy ? { start: { refusedBy, step } } : {}),
    ...(code ? { code } : {}),
  };
}
