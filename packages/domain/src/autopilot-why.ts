import type {
  AutopilotAction,
  AutopilotAskReason,
  ConfigChange,
  EpicBreakdown,
  MergeWaitReason,
  Ticket,
  WhyYou,
} from "@andy/contracts";
import { freshBuildChoice } from "./autopilot-fresh-build";
import { deployFixChoice } from "./autopilot-deploy-fix";
import { evalFixChoice } from "./autopilot-eval-fix";
import { unownedCloseChoice } from "./autopilot-unowned";
import {
  AUTOPILOT_ASK_TEXT,
  AUTOPILOT_LIMITS,
  OWN_CAP_KINDS,
  configChangeChoice,
  repairsInLastDay,
  repairsSpent,
  type AutopilotContext,
} from "./autopilot";
import {
  docFixChoice,
  docFixesSent,
  type DocFixRow,
  type DocFixesSent,
} from "./autopilot-doc-fixes";
import { breakdownChoice } from "./autopilot-drafts";
import { isHaltingMerge, isHaltingTicket } from "./critical-blockers";
import { epicSyncChoice } from "./autopilot-epic-sync";
import { moveChoice } from "./autopilot-moves";
import { failedTask } from "./autopilot-task-choice";
import { WORKFLOWS_NOT_ACCEPTED } from "./failure-cause";
import { routineChoice } from "./autopilot-routine";
import {
  answerItems,
  answersChoice,
  type AnswersQuestion,
  type AnswersTicket,
} from "./autopilot-answers";
import type { Tolerance } from "./tolerance";

/**
 * "Why you" (AI-721): on every Needs-you item of a project whose Autopilot is on, one line from
 * the act/ask rule saying why the item waits for Andy, or that Autopilot takes it on its next
 * pass. The same rules Autopilot acts by (`configChangeChoice`, `moveChoice`, `failedTask`,
 * `routineChoice`, `breakdownChoice`, `docFixChoice`); items no rule covers say so. Pure: the
 * inbox, MCP `list_needs_me` and the web all call it with the project's log.
 */

/** A Needs-you item, as far as its "Why you" needs it. */
export type WhyYouItem =
  | {
      type: "ticket";
      ticket: Pick<
        Ticket,
        "id" | "stage" | "archived" | "needsAttention" | "needsYouReason" | "sentBackReason"
      > &
        Partial<
          Pick<
            Ticket,
            "title" | "upNextRank" | "refineAssumptions" | "type" | "size" | "risk" | "confidence"
          >
        >;
      openQuestions: number;
      /**
       * AI-1015: the open questions themselves, so the rule can say whether Autopilot takes their
       * recommended answers under the Tolerance. Absent: only the count is known.
       */
      questions?: readonly AnswersQuestion[];
    }
  | { type: "config_change"; change: ConfigChange }
  | {
      type: "breakdown";
      breakdown: Pick<EpicBreakdown, "epicId" | "status" | "proposedAt" | "proposal">;
      requiredOpen: number;
    }
  | { type: "merge"; reasons: readonly MergeWaitReason[]; ticketTitle?: string }
  /** A plan change or brief: what the project is for. */
  | { type: "plan" }
  /** AI-1415: a project's weekly-review doc fixes. */
  | { type: "doc_fixes"; row: DocFixRow }
  /** An epic with no tickets yet: drafting it is auto-plan's, not Autopilot's. */
  | { type: "epic_to_break_down" }
  /** A security alert or review row. */
  | { type: "security" };

/** What the rule reads besides the item: the project's switch and log. */
export interface WhyContext extends AutopilotContext {
  /** Tickets Autopilot restarted a task on in the last 24 hours. */
  restartedToday: ReadonlySet<string>;
  /** Tickets Autopilot ever sent back to refine for a build with nothing to change. */
  sentBack: ReadonlySet<string>;
  /** Tickets Autopilot ever sent back to refine for a build that timed out twice (AI-869). */
  timeoutSentBack: ReadonlySet<string>;
  /** Whether refine picks a sent-back ticket up on its own (the project's auto-refine). */
  autoRefine: boolean;
  /** Tickets Autopilot started again after a failed start in the last 24 hours (AI-924). */
  retried: ReadonlySet<string>;
  /** Tickets with every repair refine spent (AI-924; AI-1045: `repairTries`). */
  refined: ReadonlySet<string>;
  /** Autopilot's repair refines in the last 24 hours (AI-1045: `repairsPerDay`). */
  repairsLastDay?: number;
  /** Epics Autopilot recomputed the stage of in the last 24 hours (AI-865). */
  recomputedToday: ReadonlySet<string>;
  /** Tickets Autopilot ever built fresh after their fix tasks ran out (AI-866). */
  freshBuilt?: ReadonlySet<string>;
  /** Tickets Autopilot ever started a fix build on after a failed deploy (AI-867). */
  deployFixed?: ReadonlySet<string>;
  /** Tickets Autopilot ever started a fix build on after an eval score drop (AI-1181). */
  evalFixed?: ReadonlySet<string>;
  /** AI-1015: the project's Tolerance; absent: not known, so a question's line says it is Andy's. */
  tolerance?: Tolerance;
  /** AI-1015: tickets Autopilot took recommended answers on in the last 24 hours. */
  answersLastDay?: number;
  /** AI-1415: the sections Autopilot sent doc fixes for. */
  docFixesSent?: DocFixesSent;
  now: Date;
}

const DAY_MS = 86_400_000;

/** What the context reads of a logged action (the API's view of the log fits it too). */
export type LoggedAction = Pick<
  AutopilotAction,
  "kind" | "at" | "undoneAt" | "askedBy" | "sections"
> & {
  subject: Pick<AutopilotAction["subject"], "id">;
};

/** The context for a project, from its switch and stored log (as `undoneSubjects`, `actionsInLastDay`). */
export function whyContext(
  enabled: boolean,
  state: { actions: readonly LoggedAction[] } | null,
  now: Date,
  /** The project's auto-refine; a project without the field has it on (its default). */
  autoRefine = true,
  /** AI-1015: the project's Tolerance (`toleranceOf`). */
  tolerance?: Tolerance,
): WhyContext {
  const actions = state?.actions ?? [];
  const since = now.getTime() - DAY_MS;
  const ids = (keep: (a: LoggedAction) => boolean) =>
    new Set(actions.filter(keep).map((a) => a.subject.id));
  return {
    enabled,
    undone: ids((a) => a.undoneAt !== null),
    // AI-925: Andy's Do all uses none of Autopilot's daily cap (as `actionsInLastDay`).
    lastDay: actions.filter(
      (a) => !a.askedBy && !OWN_CAP_KINDS.has(a.kind) && Date.parse(a.at) > since,
    ).length,
    repairsLastDay: repairsInLastDay(actions, now),
    restartedToday: ids((a) => a.kind === "restart_task" && Date.parse(a.at) > since),
    sentBack: ids((a) => a.kind === "send_back_no_change"),
    timeoutSentBack: ids((a) => a.kind === "send_back_timeout"),
    autoRefine,
    retried: ids((a) => a.kind === "retry_start" && Date.parse(a.at) > since),
    refined: repairsSpent(actions),
    recomputedToday: ids((a) => a.kind === "recompute_epic_stage" && Date.parse(a.at) > since),
    freshBuilt: ids((a) => a.kind === "fresh_build"),
    deployFixed: ids((a) => a.kind === "deploy_fix_build"),
    evalFixed: ids((a) => a.kind === "eval_fix_build"),
    docFixesSent: docFixesSent(actions),
    ...(tolerance
      ? {
          tolerance,
          answersLastDay: actions.filter(
            (a) => a.kind === "accept_recommendation" && !a.askedBy && Date.parse(a.at) > since,
          ).length,
        }
      : {}),
    now,
  };
}

/** The reason for one item; null while the project's Autopilot is off (no line is shown). */
export function whyYouReason(item: WhyYouItem, ctx: WhyContext): AutopilotAskReason | null {
  if (!ctx.enabled) return null;
  switch (item.type) {
    case "ticket":
      return ticketReason(item.ticket, item.openQuestions, ctx, item.questions);
    case "config_change": {
      const choice = configChangeChoice(item.change, ctx);
      return choice.act ? "next_pass" : choice.why;
    }
    case "breakdown": {
      const choice = breakdownChoice(
        item.breakdown as EpicBreakdown,
        { requiredOpen: item.requiredOpen, optionalOpen: [] },
        ctx,
      );
      if (!choice) return item.breakdown.status === "proposed" ? "in_grace" : "no_rule";
      return choice.act ? "next_pass" : choice.why;
    }
    case "merge":
      if (item.ticketTitle !== undefined && isHaltingMerge({ ticketTitle: item.ticketTitle })) {
        return "halts_all_work";
      }
      return item.reasons.includes("kept_path") ? "kept_path" : "merge_mode";
    case "plan":
      return "goal_change";
    case "doc_fixes": {
      const choice = docFixChoice(item.row, {
        ...ctx,
        docFixesSent: ctx.docFixesSent ?? new Map(),
      });
      return choice.act ? "next_pass" : choice.why;
    }
    case "epic_to_break_down":
      return "no_rule";
    case "security":
      return "security";
  }
}

function ticketReason(
  ticket: Extract<WhyYouItem, { type: "ticket" }>["ticket"],
  openQuestions: number,
  ctx: WhyContext,
  questions?: readonly AnswersQuestion[],
): AutopilotAskReason {
  // AI-901: a halting blocker is always Andy's, whatever else the rules would say.
  if (isHaltingTicket(ticket)) return "halts_all_work";
  // AI-1015: questions Autopilot answers under the Tolerance, or why they wait.
  const answers = answersReason(ticket, openQuestions, ctx, questions);
  if (answers) return answers;
  if (openQuestions > 0) return "answer_needed";
  if (ctx.undone.has(ticket.id)) return "undone";
  const move = moveChoice(ticket as Ticket, ctx);
  if (move) return move.act ? "next_pass" : move.why;
  // AI-865: an epic whose stage sync failed.
  const sync = epicSyncChoice(ticket, ctx);
  if (sync) return sync.act ? "next_pass" : sync.why;
  // AI-866: a PR whose fix tasks ran out gets one fresh build.
  const fresh = freshBuildChoice(ticket, { ...ctx, freshBuilt: ctx.freshBuilt ?? new Set() });
  if (fresh) return fresh.act ? "next_pass" : fresh.why;
  // AI-867: a failed deploy gets one fix build that is told why it failed.
  const deployFix = deployFixChoice(ticket, { ...ctx, deployFixed: ctx.deployFixed ?? new Set() });
  if (deployFix) return deployFix.act ? "next_pass" : deployFix.why;
  // AI-1181: a weekly eval score drop gets one fix build.
  const evalFix = evalFixChoice(ticket, { ...ctx, evalFixed: ctx.evalFixed ?? new Set() });
  if (evalFix) return evalFix.act ? "next_pass" : evalFix.why;
  // AI-1413: an unowned PR whose note recommends closing it is closed; any other stays Andy's.
  const unowned = unownedCloseChoice(ticket, ctx);
  if (unowned) return unowned.act ? "next_pass" : unowned.why;
  const r = ticket.needsYouReason;
  if (r?.kind === "platform_failed" || (r?.kind === "task_failed" && r.failure?.platform)) {
    return "platform_fault";
  }
  // AI-1391: any failed fix task (retried or not, or from before causes were kept): Andy's.
  if (r?.kind === "task_failed" && r.step === "fix") return "fix_pushed_nothing";
  // AI-1496: the App's workflows permission is an access setting only Andy accepts.
  if (r?.kind === "task_failed" && WORKFLOWS_NOT_ACCEPTED.test(r.failure?.evidence ?? "")) {
    return "secrets_or_cloud";
  }
  const failed = failedTask(ticket as Ticket);
  if (failed) {
    if (ctx.restartedToday.has(ticket.id)) return "restarted_once";
    // AI-869: a usage-limit failure waits for the quota reading, not a deploy.
    if (failed.failure?.cause === "quota") {
      return ctx.lastDay >= AUTOPILOT_LIMITS.perDay ? "daily_cap" : "waits_for_quota";
    }
    // AI-1181: a score drop's one automatic fix build ran; what it left is Andy's.
    if (ctx.evalFixed?.has(ticket.id)) return "eval_fix_once";
    // AI-869: a build that timed out on both attempts goes back to refine once, never restarted.
    if (failed.step === "build" && failed.failure?.cause === "timeout") {
      if (ctx.timeoutSentBack.has(ticket.id)) return "sent_back_once";
      if (!ctx.autoRefine) return "timed_out";
      return ctx.lastDay >= AUTOPILOT_LIMITS.perDay ? "daily_cap" : "next_pass";
    }
    if (ctx.sentBack.has(ticket.id)) return "sent_back_once";
    if (ctx.lastDay >= AUTOPILOT_LIMITS.perDay) return "daily_cap";
    return "waits_for_change";
  }
  // AI-924: a task that couldn't start, and a not-ready ticket in Up next.
  const routine = routineChoice(ticket, ctx);
  if (routine) return routine.act ? "next_pass" : routine.why;
  return "no_rule";
}

/**
 * The answer rule's reason (AI-1015), or null when it doesn't speak: no Tolerance known, the open
 * questions not passed in, or nothing to answer.
 */
function answersReason(
  ticket: AnswersTicket,
  openQuestions: number,
  ctx: WhyContext,
  questions: readonly AnswersQuestion[] | undefined,
): AutopilotAskReason | null {
  if (!ctx.tolerance || (openQuestions > 0 && !questions)) return null;
  const choice = answersChoice(ticket, answerItems(ticket, questions ?? []), {
    ...ctx,
    answersLastDay: ctx.answersLastDay ?? 0,
  });
  if (!choice) return null;
  return choice.act ? "next_pass" : choice.why;
}

/** The item's "Why you", or null while Autopilot is off. */
export function whyYou(item: WhyYouItem, ctx: WhyContext): WhyYou | null {
  const reason = whyYouReason(item, ctx);
  return reason ? { reason, text: AUTOPILOT_ASK_TEXT[reason] } : null;
}

/** How the inbox and MCP show it: "Why you: …". */
export const whyYouLine = (why: WhyYou): string => `Why you: ${why.text}`;

/**
 * A waiting breakdown's open required questions, from the ids of its epic's open questions (as
 * `AutopilotDrafts` counts them: one the draft can't name counts as required).
 */
export function requiredOpenOf(
  breakdown: Pick<EpicBreakdown, "questionIds" | "proposal">,
  openQuestionIds: ReadonlySet<string>,
): number {
  return breakdown.questionIds.filter(
    (id, i) => openQuestionIds.has(id) && (breakdown.proposal.questions[i]?.required ?? true),
  ).length;
}
