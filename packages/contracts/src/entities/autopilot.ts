import { z } from "zod";
import { Id, Timestamp } from "./common";
import { SectionId } from "./sections";

/**
 * Autopilot (AI-716, ADR-0247): with a project's `autopilot` switch on, the platform takes the
 * recommended action itself on Needs-you items where Andy's only job would be to press the main
 * button. Every action it takes is logged here, per project, with an Undo. Items it leaves for
 * Andy say why (`AutopilotAskReason`).
 */

/** Actions one project's log keeps; the oldest drop first (ADR-0028). */
export const AUTOPILOT_LOG_MAX = 100;

/**
 * What Autopilot did. AI-718: `restart_task` started a failed task again after a change;
 * `end_no_change` moved a manual update whose build found nothing to change to Done;
 * `send_back_no_change` sent another such build back to refine. AI-719: `move_to_done` moved a
 * ticket whose flag's only action was moving it to Done (Verifying stuck, moved by hand, checks
 * ended without a verdict). AI-720: `approve_breakdown` approved an epic breakdown that waited the
 * grace period with no open required question. AI-758: `accept_interview` accepted a milestone
 * interview's draft the same way, its epics and stories created on the milestone. AI-924:
 * `retry_start` started a task again that couldn't be dispatched (the GitHub App limit) once the
 * hour passed; `refine_again` refined a not-ready Up next ticket once, aimed at what the Ready
 * checklist misses. AI-865: `recompute_epic_stage` pressed an `epic_sync` flag's button once: the
 * epic's stage recomputed from its tickets, the flag cleared. AI-869 (ADR-0326): `send_back_timeout`
 * sent a build that timed out on both attempts back to refine to narrow or split it. AI-866:
 * `fresh_build` pressed a `fix_cap` flag's button once per ticket: its PR closed and one build
 * started from main with the failed checks' log ends. AI-867: `deploy_fix_build` started one fix
 * build once per ticket on a `deploy_failed` flag, its prompt carrying the failed deploy's jobs and
 * log end. AI-1181: `eval_fix_build` started one fix build once per ticket on an `eval_regressed`
 * flag (the weekly eval run on main scored worse). AI-1015 (ADR-0428): `accept_recommendation` took the recommended answer on a ticket,
 * whatever its scores since AI-1364 (ADR-0663): its open questions answered, its held questions accepted.
 * AI-943 (ADR-0463): `file_review_ticket` filed a weekly review's high or critical finding (until
 * AI-1536 also a weekly summary's recommended next ticket) as an Ideas ticket. AI-1053 (ADR-0488):
 * `answer_recommended` answered one question with its recommended option on Andy's Apply
 * recommended click (always `askedBy`); Undo opens the question again. AI-947 (ADR-0512):
 * `revert_change` opened a PR undoing a change whose record's verdict was `worse`;
 * `retire_rule` opened a PR removing a rule whose record read `no_effect` on two windows. Undo
 * closes the PR (refused once merged). AI-1413 (ADR-0687): `close_unowned_pr` closed an unowned PR
 * whose `pr_unowned` note's one recommendation was to close it, and cancelled its owner ticket;
 * Undo reopens the PR (refused once merged or its branch is gone) and puts the ticket back.
 * AI-1415 (ADR-0709): `send_doc_fixes` sent the weekly review's fixes to Architecture sections as
 * one docs PR, which waits for Andy's merge; Undo closes it (refused once merged) and the fixes stay
 * pending.
 */
export const AutopilotActionKind = z.enum([
  "accept_config_change",
  "reject_config_change",
  "restart_task",
  "end_no_change",
  "send_back_no_change",
  "move_to_done",
  "approve_breakdown",
  "accept_interview",
  "retry_start",
  "refine_again",
  "recompute_epic_stage",
  "send_back_timeout",
  "fresh_build",
  "deploy_fix_build",
  "eval_fix_build",
  "accept_recommendation",
  "file_review_ticket",
  "answer_recommended",
  "revert_change",
  "retire_rule",
  "close_unowned_pr",
  "send_doc_fixes",
]);
export type AutopilotActionKind = z.infer<typeof AutopilotActionKind>;

/** The Needs-you item an action settled. */
export const AutopilotSubject = z.strictObject({
  /**
   * `epic_breakdown` (AI-720): the epic whose draft was decided; `id` is the epic's id.
   * `milestone_interview` (AI-758): the milestone whose interview was accepted; `id` is its id.
   * `question` (AI-1053): a Do all row only, one open question (`id`); logged actions name its
   * ticket instead. `change_record` (AI-947): a change record (`id`, kept under the action's
   * project) whose verdict opened a revert or retire PR. `doc_fixes` (AI-1415): the project's
   * weekly-review doc fixes (`id` is the project's id; the action's `sections` names them).
   */
  type: z.enum([
    "config_change",
    "ticket",
    "epic_breakdown",
    "milestone_interview",
    "question",
    "change_record",
    "doc_fixes",
  ]),
  id: Id,
  /** One line naming the item, as the inbox row shows it. */
  title: z.string().min(1).max(200),
});
export type AutopilotSubject = z.infer<typeof AutopilotSubject>;

export const AutopilotAction = z.strictObject({
  id: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  projectId: Id,
  kind: AutopilotActionKind,
  subject: AutopilotSubject,
  /** Why it took this action: the recommendation it followed. */
  reason: z.string().min(1).max(500),
  at: Timestamp,
  /**
   * The PR the action opened (an accepted config change's rules PR) or closed (AI-1413:
   * `close_unowned_pr`); null when none.
   */
  pullRequest: z.object({ number: z.number().int().positive(), url: z.url() }).nullable(),
  undoneAt: Timestamp.nullable(),
  undoneBy: z.string().max(200).nullable(),
  /** The agent task a restart started (AI-718); Undo cancels it while it runs. */
  runId: Id.nullish(),
  /** What Undo puts back on a ticket action (AI-718): its stage and flag before the action. */
  restore: z
    .strictObject({
      /** Absent (AI-865): an epic's stage follows its tickets, so Undo leaves it. */
      stage: z
        .enum(["backlog", "ready", "in_progress", "ready_for_review", "verifying"])
        .optional(),
      /** The ticket's Needs-you reason as stored; checked against `NeedsYouReason` before use. */
      needsYouReason: z.unknown(),
      sentBackReason: z.string().max(300).nullable(),
      /** AI-924: the fields a `refine_again` may rewrite, as they were before it. */
      fields: z
        .strictObject({
          acceptanceCriteria: z.array(z.string()),
          size: z.enum(["S", "M", "L"]).nullable(),
          sizeReason: z.string().nullable(),
        })
        .nullish(),
      /**
       * AI-1015: what an `accept_recommendation` settled, so Undo opens each again: the questions
       * it answered and the held questions it accepted.
       */
      answers: z
        .strictObject({
          questionIds: z.array(Id).max(20),
          assumptionIds: z.array(Id).max(20),
        })
        .nullish(),
      /**
       * AI-943: the review finding a `file_review_ticket` made a ticket of, so Undo opens it again
       * and Autopilot never files it a second time. Absent on a weekly summary's
       * next ticket, filed until AI-1536.
       */
      finding: z
        .strictObject({ runId: z.string().min(1).max(200), findingId: z.string().min(1).max(60) })
        .nullish(),
    })
    .nullish(),
  /** When the restarted task failed again and the ticket was told why Andy is needed (AI-718). */
  failedAgainAt: Timestamp.nullish(),
  /**
   * AI-925: who asked for it with Do all on a Needs-you group; absent or null: Autopilot's own
   * pass. Taken by Autopilot's rule and logged with its Undo, but not counted in its daily cap.
   */
  askedBy: z.string().max(200).nullish(),
  /** AI-1415: the sections a `send_doc_fixes` sent fixes for. */
  sections: z.array(SectionId).max(SectionId.options.length).nullish(),
});
export type AutopilotAction = z.infer<typeof AutopilotAction>;

export const AutopilotLogState = z.object({
  /** Oldest first. */
  actions: z.array(AutopilotAction).max(AUTOPILOT_LOG_MAX),
});
export type AutopilotLogState = z.infer<typeof AutopilotLogState>;

/**
 * Why Autopilot left an item for Andy. Each has a sentence in the domain's
 * `AUTOPILOT_ASK_TEXT`, shown on the item (AI-721).
 */
export const AutopilotAskReason = z.enum([
  /** The project's switch is off. */
  "off",
  /** Nothing recommends one choice over another. */
  "no_recommendation",
  /** Andy undid Autopilot's earlier choice on this item. */
  "undone",
  /** The project's daily cap of automatic actions is used up. */
  "daily_cap",
  /** Platform feedback, filed on its own under its own daily cap (ADR-0214); past it, Andy's. */
  "platform_feedback",
  /** It spends money beyond what the caps already allow. */
  "spend",
  /** It touches secrets or cloud settings. */
  "secrets_or_cloud",
  /** It merges a kept path, which only Andy merges (ADR-0124). */
  "kept_path",
  /** Accepting would change a file that is not a kept path, so it could land unreviewed. */
  "lands_unreviewed",
  /** It changes what the project is for (a brief, a project plan). */
  "goal_change",
  /** Autopilot restarted this task once in the last 24 hours and it failed again (AI-718). */
  "restarted_once",
  /** A build that found nothing to change was already sent back to refine once (AI-718). */
  "sent_back_once",
  /** A step only Andy can do by hand (a `todo` flag: grant, apply, add a secret) (AI-719). */
  "hand_step",
  /** A required question on the draft is open: only Andy's answer settles it (AI-720). */
  "required_question",
  /** The draft proposes further epics (a split), which changes the milestone's plan (AI-720). */
  "adds_epics",
  /** A ticket's open question: Autopilot answers none, the answer decides what gets built (AI-721). */
  "answer_needed",
  /** A failed task that a restart would fail the same way: started again after a change (AI-721). */
  "waits_for_change",
  /** The platform is at fault: a restart won't help until it is fixed (AI-721). */
  "platform_fault",
  /** An epic breakdown inside its grace period, Andy's window to look first (AI-721). */
  "in_grace",
  /** Autopilot takes it on its next pass (after a sweep, deploy, commit on main or task end). */
  "next_pass",
  /** A PR the merge mode leaves for Andy: Autopilot never merges (AI-721). */
  "merge_mode",
  /** Security alerts and review findings need his judgement (AI-721). */
  "security",
  /** Autopilot has no rule for this kind of item yet (AI-721). */
  "no_rule",
  /** Andy answered some of a milestone interview's questions; the redraft with them hasn't run (AI-758). */
  "answers_pending",
  /** A milestone interview's draft can't be accepted as it stands: no epics, or a check fails (AI-758). */
  "cant_accept",
  /** It stops all work (AI-901, ADR-0299): Autopilot never settles a halting blocker. */
  "halts_all_work",
  /** A task that couldn't start waits for the GitHub limit window to pass (AI-924). */
  "waits_for_reset",
  /** A not-ready ticket's held questions wait to be asked, answered or accepted (AI-924). */
  "held_questions",
  /** Autopilot already refined this not-ready ticket once (AI-924). */
  "refined_once",
  /** A task couldn't start for a routing or settings reason a retry repeats (AI-924). */
  "fix_route",
  /** A build couldn't start because the project's builds are off; turning them on starts it (AI-868). */
  "builds_off",
  /** A task couldn't start at a cap; Autopilot starts it again once an hour has passed (AI-868). */
  "waits_for_cap",
  /** Autopilot or Do all already acted on this flag (AI-925): its task or move is under way. */
  "acted_already",
  /** The project is paused: Autopilot starts nothing there, and Do all neither (AI-925). */
  "paused",
  /** A "no PR" flag whose ticket's linked PR is open: cleared, left for the merge (AI-1327). */
  "has_open_pr",
  /** Autopilot recomputed this epic's stage once in the last 24 hours (AI-865). */
  "recomputed_once",
  /** A task that failed on the usage limit waits until the quota reading shows it reset (AI-869). */
  "waits_for_quota",
  /** A build that timed out on both attempts where auto-refine is off: refine it by hand (AI-869). */
  "timed_out",
  /** This ticket already had its one fresh build, and its PR's fix tasks ran out again (AI-866). */
  "fresh_build_once",
  /** A fix task pushed nothing, and no other starts on that head on its own (AI-1391). */
  "fix_pushed_nothing",
  /** Autopilot already started one fix build for this ticket's failed deploy (AI-867). */
  "deploy_fix_once",
  /** Autopilot already started one fix build for this ticket's eval score drop (AI-1181). */
  "eval_fix_once",
  /** A breakdown's questions propose closing, replacing or duplicating existing tickets (AI-817). */
  "replaces_tickets",
  // AI-1364: `above_tolerance_size`, `above_tolerance_risk`, `below_tolerance_confidence` and
  // `unscored` are gone: a ticket's scores no longer hold its answers.
  /**
   * AI-1015: a wrong answer would cost money or touch trust (refine's cost `spend` or `trust`),
   * which only Andy decides. Until AI-1364, `scope` held too.
   */
  "costly_answer",
  /** AI-1015: a question asked before refine's cost rating was kept, so Autopilot can't judge it. */
  "no_cost_rating",
  /**
   * AI-1015: the question or answer names security, access, spend, merge rules, the goal or a
   * milestone (Andy, Dec 22; AI-1364).
   */
  "sensitive_answer",
  /**
   * AI-1199: only Andy has the answer (refine rated it `facts`, or the recommended answer asks him
   * to supply something), so taking the recommendation would settle it with nothing.
   */
  "facts_needed",
  /** A weekly-review doc fix on a Product section, which says what the project is for (AI-1415). */
  "product_section",
  /** A weekly-review doc fix on Decisions, the record of what Andy decided (AI-1415). */
  "decisions_section",
  /** An unsent doc change from Andy, a chat or the first fill would go in the same PR (AI-1415). */
  "other_doc_changes",
  /** The docs PR holding the fixes is open and waits for its merge (AI-1415). */
  "docs_pr_open",
  /** Autopilot sent these doc fixes once and their PR closed without merging (AI-1415). */
  "doc_fixes_sent_once",
  /** Autopilot's docs PR for these fixes couldn't be finished, so it was not kept (AI-1415). */
  "doc_fixes_send_failed",
  /** A fix may hold a secret, an email address or a link to a new host (AI-1463). */
  "doc_fixes_private_text",
  /** The hourly docs PR cap is used up (AI-1415). */
  "docs_pr_cap",
]);
export type AutopilotAskReason = z.infer<typeof AutopilotAskReason>;

/**
 * "Why you" on a Needs-you item while its project's Autopilot is on (AI-721): why it waits for
 * Andy, or that Autopilot takes it soon, from the act/ask rule. `text` is `AUTOPILOT_ASK_TEXT`.
 */
export const WhyYou = z.object({ reason: AutopilotAskReason, text: z.string().max(300) });
export type WhyYou = z.infer<typeof WhyYou>;

/** A project's Autopilot, as Settings and MCP `list_autopilot_actions` show it. */
export const AutopilotView = z.object({
  projectId: Id,
  enabled: z.boolean(),
  /** Newest first. */
  actions: z.array(AutopilotAction),
  /** Actions in the last 24 hours, against `perDay`. */
  lastDay: z.number().int().nonnegative(),
  perDay: z.number().int().positive(),
});
export type AutopilotView = z.infer<typeof AutopilotView>;
