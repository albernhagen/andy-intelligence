// Failed tasks and checks (AI-1398): an agent task that failed (its kind and failure cause), the
// caps on builds and fixes, a failed or stuck post-deploy check, and the steps left for Andy.
import type {
  FailureCause,
  NeedsYouReason,
  Run,
  RunFailure,
  RunNeedsYouReason,
  RunStep,
} from "@andy/contracts";
import { NEEDS_YOU_REASON_MAX } from "@andy/contracts";
import { refusedPath, rejStep, workflowsAcceptStep } from "../needs-you-held";
import { FRESH_BUILD_ACTION } from "../fresh-build-marks";
import { REVIEW_CHECKS } from "../gate";
import { PLATFORM_CAUSES, PROTECTED_PATH, isWorkflowsRefusalFailure } from "../failure-cause";
import { PLATFORM_FIX_LABEL, PLATFORM_FIX_STEP } from "./platform";
import type {
  CauseRules,
  NeedsYouAction,
  NeedsYouAdvice,
  NeedsYouLink,
  RestartHelps,
} from "./types";

const HEADLINE: Record<RunNeedsYouReason["kind"], (step: string) => string> = {
  platform_failed: (step) => `The platform failed before the ${step} agent ran`,
  task_failed: (step) => `The ${step} task failed`,
  task_lost: (step) => `The local ${step} task was lost`,
};

const NEXT_STEP: Record<RunNeedsYouReason["kind"], (step: string) => string> = {
  platform_failed: () =>
    `Not your ticket's fault: the platform needs a fix, and starting the task again won't help. ${PLATFORM_FIX_STEP}`,
  task_failed: (step) => `Check the task's log, then start the ${step} task again.`,
  // History only (ADR-0376): the local runner is gone, so a restart runs on GitHub Actions.
  task_lost: () => "Start it again: it runs on GitHub Actions now. Or take it over.",
};

/** A failure cause in plain words (AI-653): the label MCP and the web show beside it. */
export const FAILURE_CAUSE_LABEL: Record<FailureCause, string> = {
  checks_failed: "Checks failed",
  executor_limit: "Platform limit",
  not_started: "Not started by GitHub",
  quota: "Usage limit",
  result_rejected: "Result rejected",
  runner_lost: "Your computer went away",
  sandbox_blocked: "Sandbox blocked",
  setup_failed: "Setup failed",
  timeout: "Timed out",
  turn_limit: "Turn limit",
  unknown: "Unknown cause",
};

/**
 * A failed task's headline and next step by its cause (AI-653, ADR-0236). Null: the kind's own
 * words (an unknown cause, or a lost runner, whose words already say it).
 */
const FAILURE_ADVICE: Record<
  FailureCause,
  {
    headline: (step: string) => string;
    nextStep: (step: string, failure?: Pick<RunFailure, "cause" | "evidence"> | null) => string;
    /** Words when only the agent's report or its checks point to it, not the executor. */
    hint?: { headline: (step: string) => string; nextStep: (step: string) => string };
  } | null
> = {
  checks_failed: {
    headline: (step) => `The project's checks fail on the ${step} task's code`,
    nextStep: (step) =>
      `Read the failing check in the task log, then start the ${step} task again or fix it by hand.`,
  },
  executor_limit: {
    headline: (step) => `The platform refused the ${step} task's change`,
    nextStep: () =>
      `Not your ticket's fault: the change hit a platform limit (patch size, protected path or publish), and starting it again repeats the refusal. ${PLATFORM_FIX_STEP}`,
    hint: {
      headline: (step) => `The ${step} task's report points to a platform limit`,
      nextStep: (step) =>
        `Check the task log: if the platform refused the change, the platform needs a fix; otherwise start the ${step} task again.`,
    },
  },
  not_started: {
    headline: (step) => `GitHub is not starting the ${step} task's job`,
    nextStep: (step) =>
      `Not your ticket's fault: its job stayed in GitHub's queue twice, so the agent never ran. When githubstatus.com shows Actions working, start the ${step} task again.`,
  },
  quota: {
    headline: (step) => `A usage limit stopped the ${step} task`,
    nextStep: (step) =>
      `Wait for the usage window to reset (Dashboards shows quota), then start the ${step} task again.`,
  },
  result_rejected: {
    headline: (step) => `The ${step} task's result was rejected`,
    nextStep: rejStep,
  },
  runner_lost: null,
  sandbox_blocked: {
    headline: (step) => `The sandbox blocked the ${step} task`,
    nextStep: () =>
      `Not your ticket's fault: the sandbox blocked a host, path or permission the task needs, and starting it again hits the same block. ${PLATFORM_FIX_STEP}`,
    hint: {
      headline: (step) => `The ${step} task's report points to a sandbox block`,
      nextStep: (step) =>
        `Check the evidence in the task log: if the sandbox blocked a host or path, the platform needs a fix; otherwise start the ${step} task again.`,
    },
  },
  setup_failed: {
    headline: (step) => `The ${step} task couldn't set up`,
    // The platform's line often names no step (AI-713): the log's first red step is the cause.
    nextStep: () =>
      `Not your ticket's fault: the platform failed before the agent ran (the task log's first red step in the agent job is the cause). If the task names a package that doesn't exist, fix the ticket and start the build again. Otherwise: ${PLATFORM_FIX_STEP}`,
    hint: {
      headline: (step) => `The ${step} task couldn't set up`,
      nextStep: (step) =>
        `Read the evidence: if the task names a package that doesn't exist, fix the ticket and start the build again; otherwise start the ${step} task again.`,
    },
  },
  timeout: {
    headline: (step) => `The ${step} task passed its deadline`,
    nextStep: (step) =>
      `Check the task log for where it stalled, then start the ${step} task again or split the ticket.`,
  },
  turn_limit: {
    headline: (step) => `The ${step} task ran out of turns`,
    nextStep: (step) =>
      `The ticket is likely too big for one task: split it or narrow its scope, then start the ${step} task again.`,
  },
  unknown: null,
};

/**
 * Nobody can start a fix task by hand (AI-1390), so a failed one's next step is on its PR, by
 * cause. `unknown` also serves a reason stored with no cause.
 */
const FIX_NEXT_STEP: Record<FailureCause, string> = {
  checks_failed: "Read the failing check in the task log, then fix it on the PR.",
  executor_limit:
    "Check the task log: if the platform refused the change, the platform needs a fix; otherwise finish the fix on the PR.",
  not_started:
    "GitHub never started the task's job, so nothing changed on the PR: when githubstatus.com shows Actions working, finish the fix there.",
  quota: "A usage limit stopped the task part way: finish the fix on the PR.",
  result_rejected: "Check the task log for why, then finish the fix on the PR.",
  runner_lost: "Check the task log, then finish the fix on the PR.",
  sandbox_blocked:
    "Check the evidence in the task log: if the sandbox blocked a host or path, the platform needs a fix; otherwise finish the fix on the PR.",
  setup_failed:
    "Read the evidence: if it names a package that doesn't exist, correct it on the PR; otherwise finish the fix there.",
  timeout: "Check the task log for where it stalled, then finish the fix on the PR.",
  turn_limit: "The fix didn't fit in one task: finish it on the PR.",
  unknown: "Check the task log, then finish the fix on the PR.",
};

function fixNextStep(failure: RunFailure | null): string {
  if (isWorkflowsRefusalFailure(failure)) return workflowsAcceptStep("fix");
  return PROTECTED_PATH.test(failure?.evidence ?? "")
    ? "Make the protected-path change on the PR yourself: an agent isn't allowed to."
    : FIX_NEXT_STEP[failure?.cause ?? "unknown"];
}

/**
 * A fix task the platform failed (AI-1390): nothing to finish on the PR and no build to start,
 * whatever the cause. Platform causes keep their own words, which already say so.
 */
function fixPlatformStep(failure: RunFailure | null): string {
  const cause = failure?.cause;
  const own = cause && PLATFORM_CAUSES.has(cause) ? FAILURE_ADVICE[cause] : null;
  if (own) return own.nextStep("fix");
  if (cause === "setup_failed") {
    return `Not your ticket's fault: the platform failed before the agent ran (the task log's first red step in the agent job is the cause). ${PLATFORM_FIX_STEP}`;
  }
  return NEXT_STEP.platform_failed("fix");
}

/** The failed fix task's PR as a link (AI-1390), or null. */
function fixPrLink(url: string | null | undefined): NeedsYouLink | null {
  if (!url?.startsWith("https://")) return null;
  const number = /\/pull\/(\d+)$/.exec(url)?.[1];
  return { label: number ? `Open PR #${number}` : "Open the PR", url };
}

/** The advice for a failed task's stored reason (AI-444, AI-653). */
export function failedTaskAdvice(r: RunNeedsYouReason, epic: boolean): NeedsYouAdvice {
  const failure = r.failure ?? null;
  const platform = r.kind === "platform_failed" || failure?.platform === true;
  const advice = failure ? FAILURE_ADVICE[failure.cause] : null;
  const words = advice && !platform && advice.hint ? advice.hint : advice;
  return {
    kind: r.kind,
    cause: null,
    platform,
    failure,
    headline: words ? words.headline(r.step) : HEADLINE[r.kind](r.step),
    reason: r.reason,
    // A platform cause never words a restart (AI-653), whatever its kind was stored as.
    nextStep:
      r.step === "fix"
        ? platform
          ? fixPlatformStep(failure)
          : fixNextStep(failure)
        : words
          ? words.nextStep(r.step, failure)
          : platform
            ? NEXT_STEP.platform_failed(r.step)
            : NEXT_STEP[r.kind](r.step),
    move: null,
    step: r.step,
    runId: r.runId,
    logUrl: r.logUrl,
    fixPr: fixPrLink(r.pullRequest),
    epic,
    held: [],
    heldOnly: false,
  };
}

/** Whether a failed task's restart can help, by its kind (AI-656; AI-653 classifies further). */
export const RUN_RESTART: Record<RunNeedsYouReason["kind"], RestartHelps> = {
  platform_failed: "repeats",
  task_failed: "may_repeat",
  task_lost: "helps",
};

const isStartable = (step: RunStep | null): step is "refine" | "build" =>
  step === "refine" || step === "build";

/** The label of the link to the advice's task: the post-deploy check's report, or the failed task. */
export function taskLinkLabel(advice: NeedsYouAdvice): string {
  if (advice.cause === "verify_failed") return "Open the post-deploy check's report";
  return advice.step ? `Open the ${advice.step} task` : "Open the task";
}

/**
 * A failed task's one primary action (AI-533): a restart where it can help, else its page. A
 * failed fix task leads with its PR (AI-1390), unless the platform is at fault.
 */
export function failedTaskAction(
  advice: NeedsYouAdvice & { kind: Exclude<NeedsYouReason["kind"], "system"> },
): NeedsYouAction | null {
  const log = advice.logUrl?.startsWith("https://") ? advice.logUrl : null;
  const logLink = log ? ({ kind: "link", label: "Open the task log", url: log } as const) : null;
  // A platform failure (its kind, or AI-653's cause): a restart repeats, so the platform gets
  // a fix ticket (AI-952); the task log stays among the links.
  if (advice.platform) {
    return advice.runId ? { kind: "platform_fix", label: PLATFORM_FIX_LABEL } : logLink;
  }
  if (advice.fixPr) return { kind: "link", ...advice.fixPr };
  // AI-1003: a protected-path refusal repeats on a restart: the task page leads.
  const again = RUN_RESTART[advice.kind] !== "repeats" && !refusedPath(advice);
  // AI-769: a removed plan task's ticket is settled by its build.
  if (again && advice.step === "plan")
    return { kind: "start", step: "build", label: "Start build task" };
  if (again && isStartable(advice.step))
    return { kind: "start", step: advice.step, label: `Start ${advice.step} task again` };
  // AI-1468: starting a live check ticket's build runs its live check.
  if (again && advice.step === "live-check")
    return { kind: "start", step: "build", label: "Start live check again" };
  // A task that can't be restarted leads with its page.
  if (advice.runId) return { kind: "task", label: taskLinkLabel(advice), runId: advice.runId };
  return logLink;
}

/**
 * "Verify task <id> failed it": the id in a verify_failed note stored before AI-542 kept `run`.
 * Matches stored text, so it keeps the old words (AI-692).
 */
const VERIFY_RUN = /\bVerify task ([A-Za-z0-9_-]{1,64}) failed it\b/;

/** The post-deploy check a verify_failed note names (AI-533), or null for any other cause. */
export function verifyRunOf(r: { cause: string; note: string }): string | null {
  return r.cause === "verify_failed" ? (VERIFY_RUN.exec(r.note)?.[1] ?? null) : null;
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

/**
 * AI-1386: why a failed fix task failed, before the agent's own summary (often "what I did", not
 * the failure). The run's classified cause comes first (its evidence already holds a reported
 * blocker, AI-669), then review checks still failing on the PR, named with a link. Null: no known
 * reason, so the agent's first line stands.
 */
function fixFailureWords(run: Partial<Pick<Run, "failure" | "fixRun">>): string | null {
  const failure = run.failure;
  if (failure && failure.cause !== "unknown" && failure.evidence.trim() !== "") {
    return failure.evidence;
  }
  const fix = run.fixRun;
  if (!fix || fix.outcome === "fixed" || fix.outcome === "answered") return null;
  // The task's own recorded reason says what stopped it; the count below only says what it was for.
  if (fix.reason && fix.reason.trim() !== "") return fix.reason;
  const open = fix.checks.filter((c) => REVIEW_CHECKS.includes(c)).length;
  if (open === 0) return null;
  const checks = open === 1 ? "1 failing review check" : `${open} failing review checks`;
  return `The fix task was started for ${checks} and didn't finish: read the findings on the PR (${fix.pullRequest}).`;
}

/**
 * The reason a failed run leaves on its ticket. `said`: the task's own words. The run's failure
 * cause (AI-653) goes with it; a platform cause stores the kind as `platform_failed`.
 */
export function needsYouReasonOf(
  run: Pick<Run, "id" | "step" | "links"> & Partial<Pick<Run, "failure" | "fixRun">>,
  kind: RunNeedsYouReason["kind"],
  said: string | null | undefined,
  at: Date,
): RunNeedsYouReason {
  const log = run.links.executorRun;
  const failure = run.failure ?? null;
  const pr = run.step === "fix" ? run.fixRun?.pullRequest : undefined;
  return {
    kind: kind === "task_failed" && failure?.platform ? "platform_failed" : kind,
    ...(failure ? { failure } : {}),
    step: run.step,
    runId: run.id,
    reason: failureReason((run.step === "fix" ? fixFailureWords(run) : null) ?? said),
    logUrl: log && log.startsWith("https://") ? log : null,
    ...(pr?.startsWith("https://") ? { pullRequest: pr } : {}),
    at: at.toISOString(),
  };
}

/** Failed tasks' and checks' rules (AI-656): see `CAUSE_RULES`. */
export const FAILED_TASK_RULES = {
  build_cap: {
    action: { kind: "start", step: "build", label: "Start build again" },
    restart: "may_repeat",
    group: "failed",
  },
  // AI-865: a web button, no runbook; Autopilot presses it once.
  epic_sync: {
    action: { kind: "recompute_epic", label: "Recompute the epic's stage" },
    restart: "none",
    group: "failed",
  },
  // AI-1163: a weekly eval run on main scored worse; the fix ticket's own build carries the
  // cases that got worse and the changes merged since the run before.
  eval_regressed: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "failed",
  },
  // AI-866: a fresh build from main carries the failed checks' log ends; once per ticket.
  fix_cap: { action: FRESH_BUILD_ACTION, restart: "helps", group: "failed" },
  night_skipped: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
  },
  review_no_pr: { action: { kind: "move" }, restart: "none", group: "act" },
  todo: { action: { kind: "move" }, restart: "none", group: "act" },
  verify_cap: { action: { kind: "move" }, restart: "none", group: "act" },
  verify_failed: {
    action: { kind: "start", step: "build", label: "Start a fix build" },
    restart: "helps",
    group: "failed",
  },
  verifying_moved_by_hand: { action: { kind: "move" }, restart: "none", group: "act" },
  verifying_stuck: { action: { kind: "move" }, restart: "none", group: "act" },
} satisfies CauseRules;
