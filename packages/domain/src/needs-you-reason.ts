import {
  type FailureCause,
  NEEDS_YOU_NOTE_MAX,
  NEEDS_YOU_REASON_MAX,
  PullRequestLink,
  type NeedsYouCause,
  type NeedsYouReason,
  type Run,
  type RunNeedsYouReason,
  type RunFailure,
  type RunStep,
  type SystemNeedsYouReason,
  type TicketEvent,
  type WorkTracker,
} from "@andy/contracts";
import { type AdviceTicket, heldAction, refusedPath, rejStep, withHeld } from "./needs-you-held";
import type { HeldAsk } from "./needs-you-held";
import type { NeedsYouGroup } from "./needs-you-group";

export type { AdviceTicket, HeldAsk } from "./needs-you-held";

/**
 * Why a ticket waits on Andy, and what to do: a failed agent task (AI-444, ADR-0177) or a system
 * flag (AI-473, ADR-0189). One set of words for the ticket page, the inbox, the Needs-you email
 * and MCP `status` / `list_needs_me`.
 */
export interface NeedsYouAdvice {
  kind: NeedsYouReason["kind"];
  /** What made the system flag it; null for a failed task. */
  cause: NeedsYouCause | null;
  /** The platform failed before the agent ran: starting the task again won't help. */
  platform: boolean;
  /**
   * A failed task's cause and its evidence line (AI-653, ADR-0236); null for a system flag and
   * for reasons stored before it. The evidence is untrusted text: plain text only.
   */
  failure: RunFailure | null;
  /** "The build task failed": what happened, without the task's own reason. */
  headline: string;
  /**
   * The task's own reason, or the system's note. Untrusted text: plain text only. Empty when
   * there is none.
   */
  reason: string;
  /** What Andy does next, one sentence. */
  nextStep: string;
  /** The move that settles it, offered as a button: `done` (out of Verifying, or a step for you). */
  move: "done" | null;
  /**
   * The failed task's step and id; null for a system flag, except verify_failed, whose runId is
   * the post-deploy check that failed it (its report), when the note names it.
   */
  step: RunStep | null;
  runId: string | null;
  logUrl: string | null;
  /** The ticket is an epic: it has no Refine with Claude chat (AI-656). */
  epic: boolean;
  /** A not_ready ticket's held questions (AI-1000); empty for any other cause. */
  held: HeldAsk[];
  /** They are all the Ready checklist misses: the action accepts the first (AI-1000). */
  heldOnly: boolean;
}

const HEADLINE: Record<RunNeedsYouReason["kind"], (step: string) => string> = {
  task_failed: (step) => `The ${step} task failed`,
  platform_failed: (step) => `The platform failed before the ${step} agent ran`,
  task_lost: (step) => `The local ${step} task was lost`,
};

/** What the platform failure's button does (AI-952), after the words on why a restart won't help. */
const PLATFORM_FIX_STEP =
  "Have the platform fix it files a fix ticket that an agent builds; this ticket goes on when the fix is Done.";

const NEXT_STEP: Record<RunNeedsYouReason["kind"], (step: string) => string> = {
  task_failed: (step) => `Check the task's log, then start the ${step} task again.`,
  platform_failed: () =>
    `Not your ticket's fault: the platform needs a fix, and starting the task again won't help. ${PLATFORM_FIX_STEP}`,
  task_lost: () =>
    "Start it again once your computer is back, set the ticket's Runs on to GitHub Actions, or take it over.",
};

/** A failure cause in plain words (AI-653): the label MCP and the web show beside it. */
export const FAILURE_CAUSE_LABEL: Record<FailureCause, string> = {
  executor_limit: "Platform limit",
  sandbox_blocked: "Sandbox blocked",
  setup_failed: "Setup failed",
  checks_failed: "Checks failed",
  turn_limit: "Turn limit",
  timeout: "Timed out",
  quota: "Usage limit",
  result_rejected: "Result rejected",
  runner_lost: "Your computer went away",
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
    nextStep: (step: string, failure?: { evidence: string } | null) => string;
    /** Words when only the agent's report or its checks point to it, not the executor. */
    hint?: { headline: (step: string) => string; nextStep: (step: string) => string };
  } | null
> = {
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
  checks_failed: {
    headline: (step) => `The project's checks fail on the ${step} task's code`,
    nextStep: (step) =>
      `Read the failing check in the task log, then start the ${step} task again or fix it by hand.`,
  },
  turn_limit: {
    headline: (step) => `The ${step} task ran out of turns`,
    nextStep: (step) =>
      `The ticket is likely too big for one task: split it or narrow its scope, then start the ${step} task again.`,
  },
  timeout: {
    headline: (step) => `The ${step} task passed its deadline`,
    nextStep: (step) =>
      `Check the task log for where it stalled, then start the ${step} task again or split the ticket.`,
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
  unknown: null,
};

/** A system flag's headline and next step, by cause (ADR-0189). */
export const CAUSE_ADVICE: Record<NeedsYouCause, { headline: string; nextStep: string }> = {
  questions: {
    headline: "Questions wait for your answer",
    nextStep: "Answer them on the ticket or in the inbox.",
  },
  // History only (AI-769: ticket plans were removed): a flag stored before still reads.
  // AI-899: such flags are cleared and their builds queued on their own (`LEGACY_PLAN_CAUSES`).
  plan_review: {
    headline: "Left over from plan approval, which was removed",
    nextStep:
      "Nothing to approve. Start build: it plans itself first, and queues if no agent task slot is free.",
  },
  not_ready: {
    headline: "The ticket isn't ready to build",
    nextStep:
      "Refine with Claude on the ticket to fill what the Ready checklist misses, then apply it.",
  },
  verifying_stuck: {
    headline: "Stuck in Verifying for over 2 hours",
    nextStep:
      "Check the deploy and the post-deploy check. If the change is live, move the ticket to Done; if not, move it back to In progress.",
  },
  verifying_moved_by_hand: {
    headline: "Moved to Verifying by hand, so no post-deploy check checks it",
    nextStep:
      "If the change is live, move the ticket to Done; if not, move it back to In progress.",
  },
  verify_failed: {
    headline: "The post-deploy check failed it",
    nextStep:
      "Read the post-deploy check's report, then start a fix build (it gets the failed criteria), or move the ticket by hand.",
  },
  verify_cap: {
    headline: "Post-deploy checks ended without a verdict",
    nextStep: "Check the change by hand, then move the ticket to Done or back to In progress.",
  },
  deploy_failed: {
    headline: "The deploy of its change failed",
    nextStep:
      "Check the deploy workflow's run, then start a fix build and merge again, or move the ticket by hand.",
  },
  refine_cap: {
    headline: "Refine gave up on this ticket",
    nextStep:
      "Refine with Claude on the ticket to fill what the Ready checklist misses, then apply it.",
  },
  build_cap: {
    headline: "Building gave up on this ticket",
    nextStep:
      "Read the last task's reason, then start it again (your own start isn't capped), or move the ticket back to Backlog to refine it.",
  },
  start_failed: {
    headline: "A task couldn't start",
    nextStep:
      "Fix what the note names (often the project's model settings or the ticket's model pin), then start the task again from the ticket.",
  },
  fix_cap: {
    headline: "Fix tasks are used up for this PR",
    nextStep:
      "Fix the PR's branch by hand, or close the PR. For review findings you judge not real, add the review's override label with your reason.",
  },
  sync_cap: {
    headline: "Update-from-main tasks are used up for today",
    nextStep: "Merge main into the PR by hand, or wait 24 hours for the next update from main.",
  },
  sync_stopped: {
    headline: "Its PR conflicts with main and the update from main couldn't fix it",
    nextStep:
      "Open the PR, merge main into its branch and resolve the files the note names, then push. A new head gets an update from main again on its own.",
  },
  pr_closed: {
    headline: "Its PR was closed without merging",
    nextStep: "Start a build again, move the ticket back to Backlog, or cancel it.",
  },
  merge_hold: {
    headline: "Its PR is green and only you merge it",
    nextStep: "Review the PR, then merge it yourself or send it back.",
  },
  merge_failed: {
    headline: "Its PR couldn't merge",
    nextStep: "Read the note, then merge again once the PR is clean, or merge it yourself.",
  },
  // History only (AI-769).
  plan_rejected: {
    headline: "You rejected its plan, before plan approval was removed",
    nextStep:
      "Start build: it plans itself first, and queues if no agent task slot is free. Or take the ticket over.",
  },
  epic_sync: {
    headline: "The epic's stage couldn't follow its tickets",
    nextStep:
      "It was retried 3 times already. Recompute its stage from its tickets here; its next ticket change also retries.",
  },
  night_skipped: {
    headline: "Left over from a night launch",
    nextStep: "Build it by hand once what it waits on is done.",
  },
  night_report: {
    headline: "A night launch ended",
    nextStep: "Read the report on the timeline, then merge or rework its PR.",
  },
  todo: {
    headline: "A step for you",
    nextStep: "Follow the steps in the ticket's description, then move it to Done.",
  },
  main_red_fix: {
    headline: "Main is red and its fix task didn't start",
    nextStep:
      "Open main's failing check from the note, then start the fix build here, or fix main by hand.",
  },
  platform_fix: {
    // AI-669: also a fix grouped from reported blockers, which waits for Andy on purpose.
    headline: "A platform fix waits for you to start its build",
    nextStep:
      "Read the note, then start the fix build here, or cancel the fix to hand its tickets back; the tickets waiting on it restart on their own when it is Done.",
  },
  platform_restart: {
    headline: "Its platform fix is Done; the build didn't restart",
    nextStep: "Start the build here once the note's reason is settled.",
  },
  deploy_fix: {
    headline: "A deploy failed and its fix task didn't start",
    nextStep:
      "Open the failed deploy run from the note, then start the fix build here, or fix the deploy by hand.",
  },
  pr_unowned: {
    headline: "A PR no ticket owns has waited over a day",
    nextStep:
      "Open the PR and settle what the note names: merge it, close it, or fix it. Once it merges or closes, this ticket closes itself.",
  },
  bot_pr_fix: {
    headline: "A bot's PR is red and its fix task didn't start",
    nextStep:
      "Open the bot's PR from the note, then start the fix build here, or close the PR if the change isn't wanted.",
  },
};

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
      headline: "Flagged for you while in Verifying",
    };
  }
  if (r.kind === "system") return withHeld(systemAdvice(r, epic), ticket);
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
    nextStep: words
      ? words.nextStep(r.step, failure)
      : platform
        ? NEXT_STEP.platform_failed(r.step)
        : NEXT_STEP[r.kind](r.step),
    move: null,
    step: r.step,
    runId: r.runId,
    logUrl: r.logUrl,
    epic,
    held: [],
    heldOnly: false,
  };
}

/**
 * "Verify task <id> failed it": the id in a verify_failed note stored before AI-542 kept `run`.
 * Matches stored text, so it keeps the old words (AI-692).
 */
const VERIFY_RUN = /\bVerify task ([A-Za-z0-9_-]{1,64}) failed it\b/;

/**
 * Flags of the removed plan approval (AI-769, ADR-0285). Nothing makes them any more; one left
 * stored is cleared and its build queued without Andy (AI-899, ADR-0298).
 */
export const LEGACY_PLAN_CAUSES: ReadonlySet<NeedsYouCause> = new Set([
  "plan_review",
  "plan_rejected",
]);

function systemAdvice(
  r: Omit<SystemNeedsYouReason, "note"> & { note: string },
  epic: boolean,
): NeedsYouAdvice {
  const words = CAUSE_ADVICE[r.cause];
  // verify_failed: its report is the post-deploy check's page (AI-533).
  const verifyRun = r.cause === "verify_failed" ? (VERIFY_RUN.exec(r.note)?.[1] ?? null) : null;
  return {
    kind: "system",
    cause: r.cause,
    platform: false,
    failure: null,
    headline: words.headline,
    // AI-899: the stored note of a removed step repeats its old ask ("A plan waits…").
    reason: LEGACY_PLAN_CAUSES.has(r.cause) ? "" : r.note,
    nextStep: words.nextStep,
    move: CAUSE_RULES[r.cause].action.kind === "move" ? "done" : null,
    step: r.run?.step ?? null,
    runId: r.run?.id ?? verifyRun,
    logUrl: null,
    epic,
    held: [],
    heldOnly: false,
  };
}

/** The label of the link to the advice's task: the post-deploy check's report, or the failed task. */
export function taskLinkLabel(advice: NeedsYouAdvice): string {
  if (advice.cause === "verify_failed") return "Open the post-deploy check's report";
  return advice.step ? `Open the ${advice.step} task` : "Open the task";
}

/** A place Andy settles a Needs-you flag (AI-505): a label and an https URL. */
export interface NeedsYouLink {
  label: string;
  url: string;
}

/** Causes settled on the ticket's pull request (its link leads the box), besides `pr` actions. */
const PR_LINK_CAUSES: ReadonlySet<NeedsYouCause> = new Set(["pr_closed"]);

/** Whether its links need the ticket's PR: read the history only then. */
export function adviceNeedsPr(advice: NeedsYouAdvice): boolean {
  const cause = advice.cause;
  return cause !== null && (CAUSE_RULES[cause].action.kind === "pr" || PR_LINK_CAUSES.has(cause));
}

/**
 * Where Andy settles it (AI-505): the ticket's PR for a cause that lives on the PR, then the
 * failed task's log. `pr`: the ticket's newest linked PR (`linkedPullRequest`), or null.
 */
export function needsYouLinks(
  advice: NeedsYouAdvice,
  pr: { number: number; url: string } | null,
): NeedsYouLink[] {
  const links: NeedsYouLink[] = [];
  if (pr && adviceNeedsPr(advice)) {
    links.push({ label: `Open PR #${pr.number}`, url: pr.url });
  }
  if (advice.logUrl?.startsWith("https://")) links.push({ label: "Task log", url: advice.logUrl });
  return links;
}

/**
 * The Needs-you box's one primary action (AI-533): it performs or opens the recommended next
 * step. `start`: start that agent task on the ticket. `move`: move the ticket to Done. `link`: an
 * https page (the PR, a task log, a runbook). `task`: the task's page in the app. `settings`: a
 * section of the project's settings. `refine_chat`: the ticket's Refine with Claude chat (MCP
 * `refine_chat`), where Andy fills what the Ready checklist misses (AI-656); `fields`: the
 * ticket page's details, for an epic, which has no chat (MCP `edit_ticket`). `recompute_epic`:
 * recompute the epic's stage from its tickets and clear the flag (AI-865, MCP
 * `recompute_epic_stage`). `platform_fix`: file or reuse a platform fix for the ticket's platform
 * failure and start its build (AI-952, MCP `fix_platform`). `accept_assumption`: accept a held
 * question's recommendation, when held questions are all a not_ready ticket misses (AI-1000, MCP
 * `accept_assumption`).
 */
export type NeedsYouAction =
  | { kind: "start"; step: "refine" | "build"; label: string }
  | { kind: "move"; to: "done"; label: string }
  | { kind: "link"; label: string; url: string }
  | { kind: "task"; label: string; runId: string }
  | { kind: "settings"; label: string; section: "models" }
  | { kind: "refine_chat"; label: string }
  | { kind: "accept_assumption"; label: string; assumptionId: string }
  | { kind: "fields"; label: string }
  | { kind: "recompute_epic"; label: string }
  | { kind: "platform_fix"; label: string };

/** The platform failure's one action (AI-952): a restart repeats, so the platform gets fixed. */
export const PLATFORM_FIX_LABEL = "Have the platform fix it";

/**
 * Whether starting the same agent task again can settle a cause (AI-656):
 * - `repeats`: it fails the same way (a cap, a broken route, refine with nothing left to ask), so
 *   the cause may never offer a `start` of that task;
 * - `may_repeat`: it can help when something changed (a fix landed, a flake), not always;
 * - `helps`: the restart carries what settles it (a fix build gets the failed criteria);
 * - `none`: no agent task is involved (a move, a merge, a question).
 */
export type RestartHelps = "repeats" | "may_repeat" | "helps" | "none";

/** How a cause is settled from the web (and MCP): its primary action and whether a restart helps. */
export interface CauseRule {
  /** `ask`: its own cards are the ask (questions, plans); `pr`: its PR, once known. */
  action:
    | { kind: "ask" }
    | { kind: "pr" }
    | { kind: "move" }
    | { kind: "start"; step: "refine" | "build"; label: string }
    | { kind: "settings"; label: string; section: "models" }
    | { kind: "link"; label: string; url: string }
    | { kind: "refine_chat"; label: string }
    | { kind: "recompute_epic"; label: string };
  restart: RestartHelps;
  /**
   * The inbox group it is listed under (AI-683): quick asks first, harder problems after. A
   * failed task's group is read from its kind and cause instead (`needsYouGroupOf`).
   */
  group: NeedsYouGroup;
}

/**
 * Every cause's action (AI-656). A new cause can't compile without one, and
 * `needs-you-reason.test.ts` refuses a `start` for a cause whose restart `repeats` and a cause with
 * no action. Per-ticket run caps don't refuse Andy's own start (ADR-0191: only automatic spend
 * is capped), so a cap cause's start does run.
 */
export const CAUSE_RULES: Record<NeedsYouCause, CauseRule> = {
  questions: { action: { kind: "ask" }, restart: "none", group: "decide" },
  plan_review: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
  },
  // Refine said it has nothing more to ask: another refine run learns nothing new.
  not_ready: {
    action: { kind: "refine_chat", label: "Refine with Claude" },
    restart: "repeats",
    group: "decide",
  },
  verifying_stuck: { action: { kind: "move" }, restart: "none", group: "act" },
  verifying_moved_by_hand: { action: { kind: "move" }, restart: "none", group: "act" },
  verify_failed: {
    action: { kind: "start", step: "build", label: "Start a fix build" },
    restart: "helps",
    group: "failed",
  },
  verify_cap: { action: { kind: "move" }, restart: "none", group: "act" },
  deploy_failed: {
    action: { kind: "start", step: "build", label: "Start a fix build" },
    restart: "may_repeat",
    group: "failed",
  },
  // Three refine runs already ran: talk it through instead of a fourth blind run.
  refine_cap: {
    action: { kind: "refine_chat", label: "Refine with Claude" },
    restart: "repeats",
    group: "decide",
  },
  build_cap: {
    action: { kind: "start", step: "build", label: "Start build again" },
    restart: "may_repeat",
    group: "failed",
  },
  // A broken route fails every start until the routing or the ticket's pin changes.
  start_failed: {
    action: { kind: "settings", label: "Open model settings", section: "models" },
    restart: "repeats",
    group: "failed",
  },
  fix_cap: { action: { kind: "pr" }, restart: "none", group: "failed" },
  sync_cap: { action: { kind: "pr" }, restart: "none", group: "failed" },
  sync_stopped: { action: { kind: "pr" }, restart: "none", group: "act" },
  pr_closed: {
    action: { kind: "start", step: "build", label: "Start a build again" },
    restart: "may_repeat",
    group: "act",
  },
  merge_hold: { action: { kind: "pr" }, restart: "none", group: "merge" },
  merge_failed: { action: { kind: "pr" }, restart: "none", group: "act" },
  plan_rejected: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
  },
  // AI-865: a web button, no runbook; Autopilot presses it once.
  epic_sync: {
    action: { kind: "recompute_epic", label: "Recompute the epic's stage" },
    restart: "none",
    group: "failed",
  },
  night_skipped: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
  },
  night_report: { action: { kind: "pr" }, restart: "none", group: "act" },
  todo: { action: { kind: "move" }, restart: "none", group: "act" },
  main_red_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "critical",
  },
  // AI-654: the fix's own build carries what settles it.
  platform_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "critical",
  },
  // The platform fix landed; the build failed to restart for the reason in the note.
  platform_restart: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "may_repeat",
    group: "platform",
  },
  // AI-726: the fix's own build carries what settles it, like a red main's.
  deploy_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "critical",
  },
  // AI-730: the ticket links the PR it owns; merging or closing that PR settles it.
  pr_unowned: { action: { kind: "pr" }, restart: "none", group: "act" },
  // AI-730: the fix's own build carries what settles it, like a red main's.
  bot_pr_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "failed",
  },
};

/** Whether a failed task's restart can help, by its kind (AI-656; AI-653 classifies further). */
export const RUN_RESTART: Record<RunNeedsYouReason["kind"], RestartHelps> = {
  task_failed: "may_repeat",
  platform_failed: "repeats",
  task_lost: "helps",
};

const isStartable = (step: RunStep | null): step is "refine" | "build" =>
  step === "refine" || step === "build";

/**
 * The one primary action for the advice (AI-533), or null: open questions are
 * their own ask, and a cause on the PR has none until its PR is known. `pr`: the ticket's newest
 * linked PR (`linkedPullRequest`). The web box, the inbox and MCP `status` read the same action.
 */
export function needsYouAction(
  advice: NeedsYouAdvice,
  pr: { number: number; url: string } | null,
): NeedsYouAction | null {
  const log = advice.logUrl?.startsWith("https://") ? advice.logUrl : null;
  const task = advice.runId
    ? ({ kind: "task", label: taskLinkLabel(advice), runId: advice.runId } as const)
    : null;
  if (advice.kind !== "system") {
    // A platform failure (its kind, or AI-653's cause): a restart repeats, so the platform gets
    // a fix ticket (AI-952); the task log stays among the links.
    if (advice.platform) {
      if (advice.runId) return { kind: "platform_fix", label: PLATFORM_FIX_LABEL };
      return log ? { kind: "link", label: "Open the task log", url: log } : null;
    }
    // AI-1003: a protected-path refusal repeats on a restart: the task page leads.
    const again = RUN_RESTART[advice.kind] !== "repeats" && !refusedPath(advice);
    // AI-769: a removed plan task's ticket is settled by its build.
    if (again && advice.step === "plan")
      return { kind: "start", step: "build", label: "Start build task" };
    if (again && isStartable(advice.step))
      return { kind: "start", step: advice.step, label: `Start ${advice.step} task again` };
    // A task that can't be restarted leads with its page.
    return task ?? (log ? { kind: "link", label: "Open the task log", url: log } : null);
  }
  if (!advice.cause) return null;
  const rule = CAUSE_RULES[advice.cause].action;
  switch (rule.kind) {
    case "ask":
      return null;
    case "move":
      return { kind: "move", to: "done", label: "Move to Done" };
    case "pr":
      return pr ? { kind: "link", label: `Open PR #${pr.number}`, url: pr.url } : null;
    case "refine_chat":
      // AI-1000: the chat can't settle a held question; accepting its recommendation does.
      // An epic has no Refine with Claude chat: its fields are edited on its page.
      return (
        heldAction(advice) ??
        (advice.epic ? { kind: "fields", label: "Fill the missing fields" } : rule)
      );
    default:
      return rule;
  }
}

/** A pull request page on github.com; group 1 is `owner/repo`. */
const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/\d+$/;

/**
 * The ticket's newest linked PR, any state, when its URL is a pull request page in one of the
 * project's repos (`owner/repo`, any case): the URL comes from a webhook, so it is checked.
 */
export function linkedPullRequest(
  events: readonly TicketEvent[],
  repos: readonly string[],
): { number: number; url: string; state: PullRequestLink["state"] } | null {
  const e = events.findLast((e) => e.kind === "pr_linked");
  const pr = PullRequestLink.safeParse(e?.data);
  if (!pr.success) return null;
  const repo = PR_URL.exec(pr.data.url)?.[1]?.toLowerCase();
  if (!repo || !repos.some((r) => r.toLowerCase() === repo)) return null;
  return { number: pr.data.number, url: pr.data.url, state: pr.data.state };
}

/** "The build task failed: <reason>": the advice on one line (status line, inbox row). */
export function adviceLine(advice: NeedsYouAdvice): string {
  // A system note repeats its headline in longer words: the headline alone reads cleaner.
  if (advice.kind === "system") return advice.headline;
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

/**
 * The reason a failed run leaves on its ticket. `said`: the task's own words. The run's failure
 * cause (AI-653) goes with it; a platform cause stores the kind as `platform_failed`.
 */
export function needsYouReasonOf(
  run: Pick<Run, "id" | "step" | "links"> & Partial<Pick<Run, "failure">>,
  kind: RunNeedsYouReason["kind"],
  said: string | null | undefined,
  at: Date,
): RunNeedsYouReason {
  const log = run.links.executorRun;
  const failure = run.failure ?? null;
  return {
    kind: kind === "task_failed" && failure?.platform ? "platform_failed" : kind,
    ...(failure ? { failure } : {}),
    step: run.step,
    runId: run.id,
    reason: failureReason(said),
    logUrl: log && log.startsWith("https://") ? log : null,
    at: at.toISOString(),
  };
}

/** Why the system flags a ticket (ADR-0189): its cause and the note that says what to do. */
export interface FlagWhy {
  cause: NeedsYouCause;
  note: string;
  /** The agent task it is about: the Needs-you box links it by its step (AI-542). */
  run?: { id: string; step: RunStep };
}

/**
 * The flag fields for "open questions or held gaps wait" (ADR-0189): flagged with the questions
 * as the reason, or cleared.
 */
export function questionsFlag(
  waiting: boolean,
  at: Date,
): { needsAttention: true; needsYouReason: SystemNeedsYouReason } | { needsAttention: false } {
  return waiting
    ? { needsAttention: true, needsYouReason: questionsReason(at) }
    : { needsAttention: false };
}

/** The reason open questions leave: the questions are the ask. */
export function questionsReason(at: Date): SystemNeedsYouReason {
  return systemReasonOf("questions", "Questions wait for your answer.", at);
}

/** A system flag's stored reason (ADR-0189): the note without a leading "Needs you: ", cut. */
export function systemReasonOf(
  cause: NeedsYouCause,
  note: string,
  at: Date,
  run?: FlagWhy["run"],
): SystemNeedsYouReason {
  const text = note.replace(/^Needs you:\s*/i, "").trim() || CAUSE_ADVICE[cause].headline;
  return {
    kind: "system",
    cause,
    note: text.length > NEEDS_YOU_NOTE_MAX ? `${text.slice(0, NEEDS_YOU_NOTE_MAX - 1)}…` : text,
    at: at.toISOString(),
    ...(run ? { run: { id: run.id, step: run.step } } : {}),
  };
}

/**
 * Flags a ticket Needs-you for a system cause (ADR-0189): the note goes on the timeline and is
 * stored beside the flag, so the ticket page, the inbox and MCP say why without the timeline.
 */
export async function flagForAndy(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment">,
  ticket: { projectId: string; id: string },
  cause: NeedsYouCause,
  note: string,
  at: Date = new Date(),
): Promise<void> {
  await tracker.addComment(ticket.projectId, ticket.id, note, "system");
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    { fields: { needsAttention: true, needsYouReason: systemReasonOf(cause, note, at) } },
    "system",
  );
}
