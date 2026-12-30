import {
  type FailureCause,
  NEEDS_YOU_NOTE_MAX,
  NEEDS_YOU_REASON_MAX,
  type NeedsYouCause,
  type NeedsYouReason,
  type Run,
  type RunNeedsYouReason,
  type RunFailure,
  type RunStep,
  type StartFailure,
  type SystemNeedsYouReason,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { type AdviceTicket, heldAction, refusedPath, rejStep, withHeld } from "./needs-you-held";
import type { HeldAsk } from "./needs-you-held";
import type { NeedsYouGroup } from "./needs-you-group";
import { FIX_CAP_SPENT_STEP, FRESH_BUILD_ACTION, spentFixCap } from "./fresh-build-marks";
import { CAUSE_ADVICE } from "./needs-you-advice";
import { unownedAction } from "./unowned-recommend";
import { REVIEW_CHECKS } from "./gate";
import {
  START_CODE_RULES,
  START_REFUSAL_RULES,
  startFailureOf,
  startStepOf,
} from "./start-refusal";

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
  /**
   * A `start_failed` flag's refusal and step (AI-868), stored or read from an older note; absent
   * or null for any other cause.
   */
  start?: StartFailure | null | undefined;
  /** A `start_failed` flag's stored error code (AI-660); settles the action when `start` is none. */
  startCode?: string | null | undefined;
  /** They are all the Ready checklist misses: the action accepts the first (AI-1000). */
  heldOnly: boolean;
}

const HEADLINE: Record<RunNeedsYouReason["kind"], (step: string) => string> = {
  platform_failed: (step) => `The platform failed before the ${step} agent ran`,
  task_failed: (step) => `The ${step} task failed`,
  task_lost: (step) => `The local ${step} task was lost`,
};

/** What the platform failure's button does (AI-952), after the words on why a restart won't help. */
const PLATFORM_FIX_STEP =
  "Have the platform fix it files a fix ticket that an agent builds; this ticket goes on when the fix is Done.";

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
    nextStep: (step: string, failure?: { evidence: string } | null) => string;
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

/** A deploy workflow run's page, as a deploy_failed note names it (AI-659). */
const DEPLOY_RUN =
  /\bhttps:\/\/github\.com\/[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}\/actions\/runs\/[0-9]{1,20}(?![0-9A-Za-z/])/;

/** The failed deploy's run a deploy_failed note names (AI-659), or null (notes from before it). */
export function deployRunOf(note: string): string | null {
  return DEPLOY_RUN.exec(note)?.[0] ?? null;
}

/** A system flag's link: only a deploy_failed note's run page (AI-659). */
const systemLink = (r: Pick<SystemNeedsYouReason, "cause" | "note">) =>
  r.cause === "deploy_failed" ? deployRunOf(r.note) : null;

/** The deploy_failed box's link to the failed deploy's run (AI-659). */
export const DEPLOY_RUN_LINK_LABEL = "Open the deploy run";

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
  const start = startFailureOf(r);
  return {
    kind: "system",
    cause: r.cause,
    platform: false,
    failure: null,
    headline: words.headline,
    // AI-899: the stored note of a removed step repeats its old ask ("A plan waits…").
    reason: LEGACY_PLAN_CAUSES.has(r.cause) ? "" : r.note,
    nextStep: start
      ? START_REFUSAL_RULES[start.refusedBy].nextStep
      : (startCodeRule(r)?.nextStep ??
        (spentFixCap(r.cause, r.note) ? FIX_CAP_SPENT_STEP : words.nextStep)),
    move: CAUSE_RULES[r.cause].action.kind === "move" ? "done" : null,
    step: r.run?.step ?? null,
    runId: r.run?.id ?? verifyRun,
    logUrl: systemLink(r),
    epic,
    held: [],
    heldOnly: false,
    start,
    startCode: r.startCode ?? null,
  };
}

/** The rule for a `start_failed` flag's stored error code, when its refusal was none of the five. */
function startCodeRule(r: {
  cause: NeedsYouCause;
  start?: StartFailure | null | undefined;
  startCode?: string | null | undefined;
}) {
  if (r.cause !== "start_failed" || r.start || !r.startCode) return null;
  return START_CODE_RULES[r.startCode] ?? null;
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
const PR_LINK_CAUSES: ReadonlySet<NeedsYouCause> = new Set([
  "pr_closed",
  "fix_cap",
  "sync_cap",
  "required_check_missing",
]);

/** A GitHub PR's URL, for its repository's branch rules page (AI-994). */
const GITHUB_PR = /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+$/;

/** The repository's branch rules page, from its PR's URL; null for any other URL. */
export function branchRulesUrl(prUrl: string): string | null {
  const m = GITHUB_PR.exec(prUrl);
  return m ? `${m[1]}/settings/rules` : null;
}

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
  if (advice.logUrl?.startsWith("https://")) {
    const label = advice.cause === "deploy_failed" ? DEPLOY_RUN_LINK_LABEL : "Task log";
    links.push({ label, url: advice.logUrl });
  }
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
 * `accept_assumption`). `fresh_build`: close a `fix_cap` ticket's PR and start one fresh build from
 * main with the failed checks' log ends (AI-866, MCP `build` with `fresh`). `update_start`: start one
 * more update-from-main task on a `sync_cap` ticket's PR, past the daily cap (AI-658, MCP `build`
 * with `updateFromMain`). `restore_tolerance`: set back a `tolerance_lowered` row's Tolerance and
 * move its ticket to Done (AI-1069; MCP: `set_setting` the Tolerance, then `move_ticket`).
 */
export type NeedsYouAction =
  | { kind: "start"; step: "refine" | "build"; label: string }
  | { kind: "move"; to: "done"; label: string }
  | { kind: "link"; label: string; url: string }
  | { kind: "task"; label: string; runId: string }
  | { kind: "settings"; label: string; section: "models" | "automation" }
  | { kind: "refine_chat"; label: string }
  | { kind: "accept_assumption"; label: string; assumptionId: string }
  | { kind: "fields"; label: string }
  | { kind: "recompute_epic"; label: string }
  | { kind: "platform_fix"; label: string }
  | { kind: "fresh_build"; label: string }
  | { kind: "update_start"; label: string }
  | { kind: "restore_tolerance"; label: string };

/** The `sync_cap` flag's button (AI-658). */
export const UPDATE_START_LABEL = "Start an update from main";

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
    | { kind: "fields"; label: string }
    | { kind: "recompute_epic"; label: string }
    | { kind: "fresh_build"; label: string }
    | { kind: "update_start"; label: string }
    // AI-1069: set back the project's Tolerance from before the row and clear it.
    | { kind: "restore_tolerance"; label: string }
    // AI-994: the ticket's PR's repository branch rules, once its PR is known.
    | { kind: "branch_rules"; label: string };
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
  // AI-848: editing one ticket's Blocked by breaks the cycle; the next build pass that reads
  // the flagged ticket (a cycle ticket, or one of its epic's, still in Ready) clears the flag.
  blocker_cycle: {
    action: { kind: "fields", label: "Open the ticket" },
    restart: "none",
    group: "decide",
  },
  // AI-730: the fix's own build carries what settles it, like a red main's.
  bot_pr_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "failed",
  },
  build_cap: {
    action: { kind: "start", step: "build", label: "Start build again" },
    restart: "may_repeat",
    group: "failed",
  },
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
  main_red_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "critical",
  },
  merge_failed: { action: { kind: "pr" }, restart: "none", group: "act" },
  merge_hold: { action: { kind: "pr" }, restart: "none", group: "merge" },
  night_report: { action: { kind: "pr" }, restart: "none", group: "act" },
  night_skipped: {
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
  plan_rejected: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
  },
  plan_review: {
    action: { kind: "start", step: "build", label: "Start build" },
    restart: "helps",
    group: "act",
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
  pr_closed: {
    action: { kind: "start", step: "build", label: "Start a build again" },
    restart: "may_repeat",
    group: "act",
  },
  // AI-730: the ticket links the PR it owns; merging or closing that PR settles it. AI-993: the
  // button is the note's one recommended action, on the PR (`unowned-recommend.ts`).
  pr_unowned: { action: { kind: "pr" }, restart: "none", group: "act" },
  // AI-879: the PR holds the last check's result; a new push resets the count and the flag.
  preview_check_cap: { action: { kind: "pr" }, restart: "none", group: "act" },
  questions: { action: { kind: "ask" }, restart: "none", group: "decide" },
  // Three refine runs already ran: talk it through instead of a fourth blind run.
  refine_cap: {
    action: { kind: "refine_chat", label: "Refine with Claude" },
    restart: "repeats",
    group: "decide",
  },
  // AI-994: a stale check name in the branch rules; a fix task or re-run can't make it report.
  required_check_missing: {
    action: { kind: "branch_rules", label: "Open the branch rules" },
    restart: "none",
    group: "act",
  },
  review_no_pr: { action: { kind: "move" }, restart: "none", group: "act" },
  // AI-988: a stalled PR no automatic step can move; the PR is where it is settled.
  stalled: { action: { kind: "pr" }, restart: "none", group: "act" },
  // A broken route fails every start until the routing or the ticket's pin changes. AI-868: a
  // flag's stored refusal picks its own action (`START_REFUSAL_RULES`); this is the fallback.
  start_failed: {
    action: { kind: "settings", label: "Open model settings", section: "models" },
    restart: "repeats",
    group: "failed",
  },
  // AI-658: Andy's own start needs no cap (ADR-0191): one more update from main on the PR.
  sync_cap: {
    action: { kind: "update_start", label: UPDATE_START_LABEL },
    restart: "may_repeat",
    group: "failed",
  },
  sync_stopped: { action: { kind: "pr" }, restart: "none", group: "act" },
  todo: { action: { kind: "move" }, restart: "none", group: "act" },
  // AI-1069: a weekly outcome number crossed its line and the Tolerance dropped; Restore sets it
  // back. Only Andy's press loosens a Tolerance: Autopilot never presses it.
  tolerance_lowered: {
    action: { kind: "restore_tolerance", label: "Restore tolerance" },
    restart: "none",
    group: "decide",
  },
  verify_cap: { action: { kind: "move" }, restart: "none", group: "act" },
  verify_failed: {
    action: { kind: "start", step: "build", label: "Start a fix build" },
    restart: "helps",
    group: "failed",
  },
  verifying_moved_by_hand: { action: { kind: "move" }, restart: "none", group: "act" },
  verifying_stuck: { action: { kind: "move" }, restart: "none", group: "act" },
};

/** Whether a failed task's restart can help, by its kind (AI-656; AI-653 classifies further). */
export const RUN_RESTART: Record<RunNeedsYouReason["kind"], RestartHelps> = {
  platform_failed: "repeats",
  task_failed: "may_repeat",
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
  // AI-868: what refused the start decides what settles it.
  if (advice.start) return START_REFUSAL_RULES[advice.start.refusedBy].action(advice.start.step);
  // AI-660: the stored error code of any other refusal picks its action, never model settings.
  const byCode = startCodeRule({
    cause: advice.cause,
    startCode: advice.startCode,
    start: advice.start,
  });
  if (byCode) return byCode.action(startStepOf(advice.reason));
  // AI-866: a spent fresh build leaves the PR to Andy.
  const spent = spentFixCap(advice.cause, advice.reason);
  const rule = spent ? ({ kind: "pr" } as const) : CAUSE_RULES[advice.cause].action;
  switch (rule.kind) {
    case "ask":
      return null;
    case "move":
      return { kind: "move", to: "done", label: "Move to Done" };
    case "pr":
      if (!pr) return null;
      // AI-993: an unowned PR's note names one recommended action; its button does it.
      if (advice.cause === "pr_unowned") return unownedAction(advice.reason, pr);
      return { kind: "link", label: `Open PR #${pr.number}`, url: pr.url };
    case "branch_rules": {
      const url = pr ? branchRulesUrl(pr.url) : null;
      if (url) return { kind: "link", label: rule.label, url };
      return pr ? { kind: "link", label: `Open PR #${pr.number}`, url: pr.url } : null;
    }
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
  return {
    kind: kind === "task_failed" && failure?.platform ? "platform_failed" : kind,
    ...(failure ? { failure } : {}),
    step: run.step,
    runId: run.id,
    reason: failureReason((run.step === "fix" ? fixFailureWords(run) : null) ?? said),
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

/**
 * AI-872: a flag whose only ask is a merge Andy makes himself (`merge_hold`, a PR the gate holds
 * for a protected path). The inbox lists that PR under To merge instead, so the flag is no
 * Needs-you row and isn't counted. Open questions replace the reason, so they still show.
 */
export function onlyToMerge(ticket: Pick<Ticket, "needsYouReason">): boolean {
  const reason = ticket.needsYouReason;
  return reason?.kind === "system" && reason.cause === "merge_hold";
}

/** The reason open questions leave: the questions are the ask. */
export function questionsReason(at: Date): SystemNeedsYouReason {
  return systemReasonOf("questions", "Questions wait for your answer.", at);
}

/** What a `start_failed` flag stores about the refusal (AI-868, AI-660). */
export interface StartRefusalInfo {
  start?: StartFailure | undefined;
  /** The start error's `DomainError` code. */
  code?: string | undefined;
}

/** A system flag's stored reason (ADR-0189): the note without a leading "Needs you: ", cut. */
export function systemReasonOf(
  cause: NeedsYouCause,
  note: string,
  at: Date,
  run?: FlagWhy["run"],
  refusal?: StartRefusalInfo,
): SystemNeedsYouReason {
  const text = note.replace(/^Needs you:\s*/i, "").trim() || CAUSE_ADVICE[cause].headline;
  return {
    kind: "system",
    cause,
    note: text.length > NEEDS_YOU_NOTE_MAX ? `${text.slice(0, NEEDS_YOU_NOTE_MAX - 1)}…` : text,
    at: at.toISOString(),
    ...(run ? { run: { id: run.id, step: run.step } } : {}),
    ...(refusal?.start
      ? { start: { refusedBy: refusal.start.refusedBy, step: refusal.start.step } }
      : {}),
    ...(refusal?.code ? { startCode: refusal.code } : {}),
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
  await writeFlag(tracker, ticket, note, systemReasonOf(cause, note, at));
}

/**
 * Flags a ticket `start_failed` (AI-868) with what refused the start; `start` left out when it
 * is none of the five refusals. `startRecorded` marks it written since then, so a flag without
 * `start` isn't read as an older one.
 */
export async function flagStartFailed(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment">,
  ticket: { projectId: string; id: string },
  note: string,
  at: Date,
  refusal?: StartRefusalInfo,
): Promise<void> {
  await writeFlag(tracker, ticket, note, {
    ...systemReasonOf("start_failed", note, at, undefined, refusal),
    startRecorded: true,
  });
}

async function writeFlag(
  tracker: Pick<WorkTracker, "updateTicket" | "addComment">,
  ticket: { projectId: string; id: string },
  note: string,
  reason: SystemNeedsYouReason,
): Promise<void> {
  await tracker.addComment(ticket.projectId, ticket.id, note, "system");
  await tracker.updateTicket(
    ticket.projectId,
    ticket.id,
    { fields: { needsAttention: true, needsYouReason: reason } },
    "system",
  );
}
