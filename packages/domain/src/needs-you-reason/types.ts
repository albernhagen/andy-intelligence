// The shapes every kind of Needs-you cause shares (AI-1398): the advice, its action, a cause's
// rule and a flag's why. Each kind's own words and rules live in its own file beside this one.
import type {
  NeedsYouCause,
  NeedsYouReason,
  RunFailure,
  RunStep,
  StartFailure,
} from "@andy/contracts";
import type { HeldAsk } from "../needs-you-held";
import type { NeedsYouGroup } from "../needs-you-group";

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
  /** A failed fix task's PR (AI-1390), where Andy finishes the fix; absent or null otherwise. */
  fixPr?: NeedsYouLink | null | undefined;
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

/** A place Andy settles a Needs-you flag (AI-505): a label and an https URL. */
export interface NeedsYouLink {
  label: string;
  url: string;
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
 * more update-from-main task on the PR of a `sync_cap` ticket, past the daily cap (AI-658), or of a
 * `sync_stopped` one, within it (AI-1529; MCP `build` with `updateFromMain`). `restore_tolerance`: set back a `tolerance_lowered` row's Tolerance and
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

/** One kind's share of `CAUSE_RULES`: only causes, each with a rule. */
export type CauseRules = Partial<Record<NeedsYouCause, CauseRule>>;

/** Why the system flags a ticket (ADR-0189): its cause and the note that says what to do. */
export interface FlagWhy {
  cause: NeedsYouCause;
  note: string;
  /** The agent task it is about: the Needs-you box links it by its step (AI-542). */
  run?: { id: string; step: RunStep };
}

/** What a `start_failed` flag stores about the refusal (AI-868, AI-660). */
export interface StartRefusalInfo {
  start?: StartFailure | undefined;
  /** The start error's `DomainError` code. */
  code?: string | undefined;
}
