import { NEEDS_YOU_REASON_MAX, type NeedsYouReason, type Run, type Ticket } from "@andy/contracts";

/**
 * Why a failed agent task flagged its ticket, and what to do (AI-444, ADR-0177): one set of words
 * for the ticket page, the inbox and MCP `status` / `list_needs_me`.
 */
export interface NeedsYouAdvice {
  kind: NeedsYouReason["kind"];
  /** The platform failed before the agent ran: starting the task again won't help. */
  platform: boolean;
  /** "The build task failed": what happened, without the task's own reason. */
  headline: string;
  /** The task's own reason. Untrusted text: plain text only. Empty when it gave none. */
  reason: string;
  /** What Andy does next, one sentence. */
  nextStep: string;
  step: NeedsYouReason["step"];
  runId: string;
  logUrl: string | null;
}

const HEADLINE: Record<NeedsYouReason["kind"], (step: string) => string> = {
  task_failed: (step) => `The ${step} task failed`,
  platform_failed: (step) => `The platform failed before the ${step} agent ran`,
  task_lost: (step) => `The local ${step} task was lost`,
};

const NEXT_STEP: Record<NeedsYouReason["kind"], (step: string) => string> = {
  task_failed: (step) => `Check the task's log, then start the ${step} task again.`,
  platform_failed: () =>
    "Not your ticket's fault: the platform needs a fix. Starting the task again won't help until it is fixed.",
  task_lost: () =>
    "Start it again once the runner is back, set the ticket's executor to actions, or take it over.",
};

/** The advice for a flagged ticket with a stored reason; null for any other ticket. */
export function needsYouAdvice(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason">,
): NeedsYouAdvice | null {
  const r = ticket.needsYouReason;
  if (!ticket.needsAttention || !r) return null;
  return {
    kind: r.kind,
    platform: r.kind === "platform_failed",
    headline: HEADLINE[r.kind](r.step),
    reason: r.reason,
    nextStep: NEXT_STEP[r.kind](r.step),
    step: r.step,
    runId: r.runId,
    logUrl: r.logUrl,
  };
}

/** "The build task failed: <reason>": the advice on one line (status line, inbox row). */
export function adviceLine(advice: NeedsYouAdvice): string {
  return advice.reason ? `${advice.headline}: ${advice.reason}` : advice.headline;
}

/** The first non-empty line of the task's own words, cut to what the ticket stores. */
export function failureReason(text: string | null | undefined): string {
  const line =
    (text ?? "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? "";
  return line.length > NEEDS_YOU_REASON_MAX ? `${line.slice(0, NEEDS_YOU_REASON_MAX - 1)}…` : line;
}

/** The reason a failed run leaves on its ticket. `said`: the task's own words. */
export function needsYouReasonOf(
  run: Pick<Run, "id" | "step" | "links">,
  kind: NeedsYouReason["kind"],
  said: string | null | undefined,
  at: Date,
): NeedsYouReason {
  const log = run.links.executorRun;
  return {
    kind,
    step: run.step,
    runId: run.id,
    reason: failureReason(said),
    logUrl: log && log.startsWith("https://") ? log : null,
    at: at.toISOString(),
  };
}
