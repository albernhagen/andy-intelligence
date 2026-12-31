import type { Run, RunOutcome, RunStatus, RunStep } from "@andy/contracts";
import { WAITING_FOR_RUNNER, waitsForRunner } from "@andy/domain";
import { count, elapsed } from "@/lib/format";

/**
 * The words an agent task page shows: its summary line, status badge, step titles and error
 * reason. Split from `RunPage.tsx` (AI-1099).
 */

/** The harness's own wall time, else ended minus started; null while either is missing. */
export function wallMs(run: Pick<Run, "usage" | "startedAt" | "endedAt">): number | null {
  if (run.usage?.wallMs != null) return run.usage.wallMs;
  if (!run.startedAt || !run.endedAt) return null;
  return Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt));
}

/** The gate's verdict on a build's PR in words; null when the gate hasn't looked at it. */
export function gateText(run: Pick<Run, "wouldAutoMerge" | "gateReasons">): string | null {
  if (run.wouldAutoMerge === null) return null;
  if (run.wouldAutoMerge) return "would merge on its own";
  return run.gateReasons.length
    ? `waits for you: ${run.gateReasons.map(words).join(", ")}`
    : "waits for you";
}

const words = (code: string) => code.replaceAll("_", " ");

export const OUTCOME_TEXT: Record<RunOutcome, string> = {
  failed: "failed",
  merged_clean: "merged with no rework",
  reverted: "reverted",
  reworked: "merged after rework",
};

/** "Building", "Built"… for the summary line, by step and whether it is still going. */
export const STEP_VERBS: Record<RunStep, [going: string, done: string]> = {
  "architecture-review": ["Reviewing the architecture", "Reviewed the architecture"],
  "brief-chat": ["Chatting about the brief", "Chatted about the brief"],
  build: ["Building", "Built"],
  chat: ["Chatting with Andy Intelligence", "Chatted with Andy Intelligence"],
  "design-review": ["Reviewing the design", "Reviewed the design"],
  "draft-brief": ["Drafting the brief", "Drafted the brief"],
  "epic-chat": ["Drafting an epic's tickets", "Drafted an epic's tickets"],
  "first-fill": ["Drafting empty sections", "Drafted empty sections"],
  fix: ["Fixing", "Fixed"],
  ideate: ["Shaping an idea", "Idea shaped"],
  "ideate-chat": ["Chatting about an idea", "Chatted about an idea"],
  improve: ["Proposing weekly fixes", "Proposed weekly fixes"],
  integrate: ["Running the e2e command", "Ran the e2e command"],
  "live-check": ["Checking what happened", "Checked what happened"],
  "merged-pr-audit": ["Auditing merged PRs", "Audited merged PRs"],
  "milestone-chat": ["Interviewing about a milestone", "Interviewed about a milestone"],
  "milestone-review": ["Reviewing a milestone", "Reviewed a milestone"],
  plan: ["Planning", "Planned"],
  "plan-chat": ["Chatting about the plan", "Chatted about the plan"],
  "plan-epic": ["Drafting tickets", "Drafted tickets"],
  "plan-project": ["Planning the project", "Planned the project"],
  "preview-check": ["Checking the preview", "Checked the preview"],
  "product-review": ["Reviewing the product", "Reviewed the product"],
  refine: ["Refining", "Refined"],
  "refine-chat": ["Chatting about a ticket", "Chatted about a ticket"],
  review: ["Reviewing", "Reviewed"],
  scout: ["Checking models", "Models checked"],
  summarize: ["Summarizing", "Summarized"],
  "summary-chat": ["Writing the weekly summary", "Wrote the weekly summary"],
  sync: ["Updating from main", "Updated from main"],
  verify: ["Checking the deploy", "Deploy checked"],
};

/** The page title per step: "Refine", "Build". */
export const STEP_TITLE: Record<RunStep, string> = {
  "architecture-review": "Weekly architecture review",
  "brief-chat": "Brief chat turn",
  build: "Build",
  chat: "Chat with Andy Intelligence turn",
  "design-review": "Weekly design review",
  "draft-brief": "Draft the brief",
  "epic-chat": "Epic draft turn",
  "first-fill": "Draft empty sections",
  fix: "Fix",
  ideate: "Shape an idea",
  "ideate-chat": "Shape an idea chat turn",
  improve: "Weekly Improve run",
  integrate: "Integrator",
  "live-check": "Live check",
  "merged-pr-audit": "Weekly merged PR audit",
  "milestone-chat": "Milestone interview turn",
  "milestone-review": "Review a milestone",
  plan: "Plan",
  "plan-chat": "Plan chat turn",
  "plan-epic": "Draft an epic's tickets",
  "plan-project": "Plan the project",
  "preview-check": "Preview check",
  "product-review": "Weekly product review",
  refine: "Refine",
  "refine-chat": "Refine chat turn",
  review: "Review",
  scout: "Model check (removed)",
  summarize: "Summarize",
  "summary-chat": "Weekly state of the system",
  sync: "Update from main",
  verify: "Post-deploy check",
};

const STATUS_WORD: Record<Run["status"], string> = {
  cancelled: "Cancelled",
  failed: "Failed",
  queued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
};

/** Whole minutes once past one: "1 min", "12 min"; seconds before that. */
export const about = (ms: number) => elapsed(ms < 60_000 ? ms : Math.round(ms / 60_000) * 60_000);

/** AI-1495: "Waiting for a GitHub runner", for a task whose job GitHub hasn't started. */
export const WAITING_TEXT = `${WAITING_FOR_RUNNER.charAt(0).toUpperCase()}${WAITING_FOR_RUNNER.slice(1)}`;

/** The status a task's marker is coloured by: one waiting for a runner isn't running yet. */
export const shownStatus = (run: Pick<Run, "status" | "runnerWaitSince">): RunStatus =>
  waitsForRunner(run) ? "queued" : run.status;

/**
 * The badge: "Running · 1 min" while it runs (from when it started), "Succeeded · 12 min" after,
 * "Waiting for a GitHub runner · 3 min" before its job starts.
 */
export function statusText(
  run: Pick<Run, "status" | "createdAt" | "startedAt" | "endedAt" | "usage"> &
    Partial<Pick<Run, "runnerWaitSince">>,
  now: Date,
): string {
  if (waitsForRunner(run) && run.runnerWaitSince) {
    return `${WAITING_TEXT} · ${about(now.getTime() - Date.parse(run.runnerWaitSince))}`;
  }
  const word = STATUS_WORD[run.status];
  if (run.status === "running") {
    const since = run.startedAt ?? run.createdAt;
    return since ? `${word} · ${about(now.getTime() - Date.parse(since))}` : word;
  }
  const wall = wallMs(run);
  return run.status !== "queued" && wall !== null ? `${word} · ${about(wall)}` : word;
}

/** "It waits on your answer to one question." */
export function waitingText(n: number): string {
  return n === 1
    ? "It waits on your answer to one question."
    : `It waits on your answers to ${count(n)} questions.`;
}

/** "PR #72", or "Pull request" for a URL without a number. */
export function prLabel(url: string): string {
  const n = /\/pull\/(\d+)/.exec(url)?.[1];
  return n ? `PR #${n}` : "Pull request";
}

/**
 * One sentence on what the agent task did or is doing (AI-340), from fields the API already
 * returns: "Refining AI-3 for 12 min on sonnet", "Built AI-7 in 10 min: PR #72, waits for you:
 * protected path", "Failed after 3 min: <first line of the error>".
 */
export function runSummary(
  run: Pick<
    Run,
    | "step"
    | "status"
    | "route"
    | "modelVersion"
    | "createdAt"
    | "startedAt"
    | "endedAt"
    | "usage"
    | "links"
    | "error"
    | "wouldAutoMerge"
    | "gateReasons"
  > &
    Partial<Pick<Run, "runnerWaitSince">>,
  ticketKey: string | null,
  now: Date,
): string {
  const [going, done] = STEP_VERBS[run.step];
  // A sentence reads in whole minutes once past one ("10 min", not "10 min 10 s").
  const about = (ms: number) => elapsed(ms < 60_000 ? ms : Math.round(ms / 60_000) * 60_000);
  const what = ticketKey ? ` ${ticketKey}` : "";
  const on = ` on ${run.modelVersion ?? run.route.model}`;
  const wall = wallMs(run);
  if (waitsForRunner(run)) return `${WAITING_TEXT}: ${going.toLowerCase()}${what}${on}.`;
  switch (run.status) {
    case "queued":
      return `Waiting to start: ${going.toLowerCase()}${what}${on}.`;
    case "running": {
      const since = run.startedAt ?? run.createdAt;
      if (!since) return `${going}${what}${on}.`;
      return `${going}${what} for ${about(now.getTime() - Date.parse(since))}${on}.`;
    }
    case "succeeded": {
      const took = wall === null ? "" : ` in ${about(wall)}`;
      const pr = run.links.pullRequest ? prLabel(run.links.pullRequest) : null;
      const gate = gateText(run);
      const tail = [pr, gate].filter(Boolean).join(", ");
      return `${done}${what}${took}${tail ? `: ${tail}` : ""}.`;
    }
    case "failed": {
      const after = wall === null ? "" : ` after ${about(wall)}`;
      return `Failed${after}: ${reasonOr(run.error, `${going.toLowerCase()}${what}`)}`;
    }
    case "cancelled":
      return `Cancelled: ${reasonOr(run.error, `${going.toLowerCase()}${what}`)}`;
  }
}

/** The error's first non-blank line as a sentence, else `fallback`: "Checks failed." */
function reasonOr(error: string | null | undefined, fallback: string): string {
  const reason = errorReason(error)?.first ?? fallback;
  return `${reason}${reason.endsWith(".") ? "" : "."}`;
}

/**
 * An error split once for the summary line and the page: its first non-blank line, and whether
 * more lines follow (then the page shows it in full). Null when it says nothing.
 */
export function errorReason(
  error: string | null | undefined,
): { first: string; more: boolean } | null {
  const [first, ...rest] = (error ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (first === undefined) return null;
  return { first, more: rest.length > 0 };
}
