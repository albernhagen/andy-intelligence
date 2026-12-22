import type { Run, StartFailure, StartRefusal, SystemNeedsYouReason } from "@andy/contracts";
import { BuildsOff, DomainError, NoRoute } from "./errors";
import type { NeedsYouAction, RestartHelps } from "./needs-you-reason";
import { DISPATCH_FAILED_TEXT, START_FAILED_RUN_TEXT, START_RETRY_WAIT_MS } from "./runs/shared";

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

/**
 * Whether a transient dispatch error has had its one retry (AI-931). `runs` are the ticket's runs
 * of one step, newest first; the newest streak that never reached the executor counts, and only
 * failures within twice START_RETRY_WAIT_MS of `now` (older ones were already flagged and cleared). The
 * first failure is retried on a later dispatch pass; the second is flagged. Every failure of the
 * dispatch path records START_FAILED_RUN_TEXT (runs/dispatch.ts), so none goes uncounted.
 */
export function dispatchRetrySpent(runs: readonly Run[], now: Date): boolean {
  // Wider than the retry delay (START_RETRY_WAIT_MS plus 60s slack), or the retry's own failure
  // would see the first one as out of window.
  const since = now.getTime() - 2 * START_RETRY_WAIT_MS;
  let failed = 0;
  for (const r of runs) {
    const never = r.status === "failed" && r.executor === null;
    if (!never || !r.error?.startsWith(START_FAILED_RUN_TEXT)) break;
    if (r.endedAt === null || new Date(r.endedAt).getTime() < since) break;
    failed++;
  }
  return failed >= 2;
}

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
  const head = r.note.split(":")[0] ?? "";
  return {
    refusedBy: r.note.includes(DISPATCH_FAILED_TEXT) ? "dispatch" : "routing",
    step: /\brefine\b/i.test(head) ? "refine" : "build",
  };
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
      "GitHub refused the agent task, often for its hourly API limit. Start it again, or Autopilot tries once after an hour.",
  },
};
