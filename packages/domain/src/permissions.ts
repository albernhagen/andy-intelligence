import type { EventActor, Run, RunStep } from "@andy/contracts";
import { DomainError } from "./errors";

/**
 * The one permission function for owner-only rules (AI-19). Every rule that only the owner may
 * use asks `can` (or `requireCan`); nothing else compares actors. Today the owner is the single
 * allow-listed user: every `user:<uid>` actor passed the API's allow-list, and the stored
 * legacy actor `andy` means the owner. Agents and the system get none of these actions; what
 * they may do is decided by the rules themselves. Project members (AI-18) change only this file.
 */
export const OWNER_ACTIONS = {
  force_move: "force a stage move",
  reopen_ticket: "reopen a cancelled ticket",
  cancel_ticket: "cancel a ticket",
  archive_ticket: "archive a ticket",
  set_up_next: "move a ticket between Ideas and Up next",
  start_run: "start an agent task",
  answer_question: "answer a question",
  promote_assumption: "promote an assumption",
  accept_assumption: "accept a held gap",
  decide_plan: "approve or reject a plan",
  decide_breakdown: "approve or send back an epic breakdown",
  set_worker: "choose who works a ticket",
  change_project_settings: "change project settings",
  decide_config_change: "accept or reject a config proposal",
  undo_autopilot: "undo an Autopilot action",
  change_routing: "change model routing",
  change_spend_caps: "change the global spend caps",
  clear_quota_idle: "clear a quota idle",
  submit_brief: "submit a project brief",
  edit_sections: "edit, discard or send product and architecture sections",
  send_review_fixes: "send the weekly review's architecture doc fixes on their own",
  chat: "chat with Andy Intelligence",
  register_project: "create a project",
  send_test_email: "send a test email",
  change_email_settings: "change the daily digest email",
  change_milestones: "create, edit or order milestones, or attach an epic to one",
  merge_pr: "merge a pull request through merge_pr",
  release: "promote or roll back a release",
  reserve_adr_number: "reserve an ADR number",
  epic_check: "turn an epic's check on or off, or close an epic waiting for it",
  mark_urgent: "mark a ticket urgent or not urgent",
  recompute_epic_stage: "recompute an epic's stage from its tickets",
  update_baseline: "open a platform files update PR",
  start_bump: "start a security bump ticket by hand",
  start_catch_up: "open a platform manual update ticket by hand",
  start_task_evals: "start a task eval run",
  add_eval_case: "add a past agent task as an eval case",
  change_baseline_config:
    "turn a platform file or rule off, keep it local, or skip a manual update",
} as const;

export type OwnerAction = keyof typeof OWNER_ACTIONS;

/** The actor Autopilot acts as (AI-717, ADR-0247): set by code, never by a request. */
export const AUTOPILOT_ACTOR = "autopilot" satisfies EventActor;

/**
 * The owner actions Autopilot may take on Andy's standing choice (ADR-0247), and only these.
 * A project whose switch is off gets none: the Autopilot service checks the switch first.
 */
export const AUTOPILOT_ACTIONS: ReadonlySet<OwnerAction> = new Set<OwnerAction>([
  "decide_config_change",
  // AI-718 (ADR-0258): restart a failed task after a change (automatic, so the per-ticket run
  // caps and spend caps hold), and end a manual update whose build found nothing to change.
  // AI-943: `start_run` also lets it ticket a weekly review's finding (`SystemReviewsPage.decide`).
  "start_run",
  "force_move",
  // AI-720: approve an epic breakdown with no open required question after its grace period.
  // Never `decide_plan`, `submit_brief` or `change_milestones`: plans, briefs and milestones
  // stay Andy's.
  "decide_breakdown",
  // AI-865: press an `epic_sync` flag's button once: the epic's stage recomputed from its tickets.
  "recompute_epic_stage",
  // AI-1015 (ADR-0428), AI-1364: take the recommended answer on a ticket's question unless it is
  // about spend, trust, merge rules or goals: an open question answered or a held question
  // accepted. Undo reopens it.
  "answer_question",
  "accept_assumption",
  // AI-1415 (ADR-0709): send the weekly review's Architecture fixes as a docs PR Andy merges.
  // Never `edit_sections`: it can't save, edit or discard a section change, or send anyone else's.
  "send_review_fixes",
]);

/** The stored actor before AI-19; read as the owner forever (no migration). */
const LEGACY_OWNER = "andy";

/** The display label of the owner, derived at read time and never stored. */
export const OWNER_LABEL = "Andy";

/** The actor a signed-in user acts as: their auth uid, never their email (ADR-0015). */
export function userActor(uid: string): EventActor {
  if (!uid) throw new Error("a signed-in user needs a uid");
  return `user:${uid}`;
}

export function isOwner(actor: EventActor): boolean {
  return actor === LEGACY_OWNER || actor.startsWith("user:");
}

/**
 * Whether `actor` may do `action` in project `projectId`. The project is unused until members
 * (AI-18), which decide per project.
 */
export function can(actor: EventActor, action: OwnerAction, projectId: string | null): boolean {
  void projectId;
  if (actor === AUTOPILOT_ACTOR) return AUTOPILOT_ACTIONS.has(action);
  return isOwner(actor);
}

/** `can`, or a `forbidden` DomainError saying who may: the same code callers get today. */
export function requireCan(actor: EventActor, action: OwnerAction, projectId: string | null): void {
  if (can(actor, action, projectId)) return;
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message: "owner-only action refused",
      component: "permissions",
      action,
      actor,
      projectId,
    }),
  );
  throw new DomainError("forbidden", `only the owner can ${OWNER_ACTIONS[action]}`);
}

/**
 * The agent path's own rule (AI-134), separate from the owner's: a project-level agent task (no
 * ticket) records only its own step's result, as `agent:<runId>`. The owner started the run
 * (`start_run`); `can` still refuses every agent. Returns the actor to record the result as.
 */
export function requireOwnAgentTask(
  run: Pick<Run, "id" | "step" | "ticketId">,
  step: RunStep,
): EventActor {
  if (run.step === step && run.ticketId === null) return `agent:${run.id}`;
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message: "agent task result refused",
      component: "permissions",
      runId: run.id,
      step: run.step,
      wanted: step,
    }),
  );
  throw new DomainError("forbidden", `only a ${step} agent task can record a ${step} result`);
}

/** How history shows an actor: the owner (old `andy` or a user uid) by label; others as stored. */
export function actorLabel(actor: EventActor): string {
  if (actor === AUTOPILOT_ACTOR) return "Autopilot";
  return isOwner(actor) ? OWNER_LABEL : actor;
}

/**
 * The agent path's rule for epic breakdowns (AI-383): a plan-epic agent task records a breakdown
 * only for the epic it ran on, as `agent:<runId>`. Returns the actor to record the result as.
 */
export function requireOwnEpicTask(
  run: Pick<Run, "id" | "step" | "ticketId">,
  epicId: string,
): EventActor {
  if (run.step === "plan-epic" && run.ticketId === epicId) return `agent:${run.id}`;
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message: "agent task result refused",
      component: "permissions",
      runId: run.id,
      step: run.step,
      wanted: "plan-epic",
    }),
  );
  throw new DomainError(
    "forbidden",
    "only a plan-epic agent task on this epic can record its breakdown",
  );
}
