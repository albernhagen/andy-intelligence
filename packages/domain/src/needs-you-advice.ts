import type { NeedsYouCause } from "@andy/contracts";

/** A system flag's headline and next step, by cause (ADR-0189). */
export const CAUSE_ADVICE: Record<NeedsYouCause, { headline: string; nextStep: string }> = {
  blocker_cycle: {
    headline: "Tickets block each other in a Blocked by cycle",
    nextStep:
      "Open one of the tickets the note names and remove the other from its Blocked by. The flag clears on the next build check while a ticket of the cycle (or of its epic) is still in Ready; otherwise clear it here.",
  },
  bot_pr_fix: {
    headline: "A PR no ticket owns is red and its fix task didn't start",
    nextStep:
      "Open the PR from the note, then start the fix build here, or close the PR if the change isn't wanted.",
  },
  build_cap: {
    headline: "The ticket reached its build limit",
    nextStep:
      "Read the last task's reason, then start it again (your own start isn't capped), or move the ticket back to Backlog to refine it.",
  },
  deploy_failed: {
    headline: "The deploy of its change failed",
    nextStep:
      "Check the deploy workflow's run, then start a fix build and merge again, or move the ticket by hand.",
  },
  deploy_fix: {
    headline: "A deploy failed and its fix task didn't start",
    nextStep:
      "Open the failed deploy run from the note, then start the fix build here, or fix the deploy by hand.",
  },
  epic_sync: {
    headline: "The epic's stage couldn't follow its tickets",
    nextStep:
      "It was retried 3 times already. Recompute its stage from its tickets here; its next ticket change also retries.",
  },
  eval_regressed: {
    headline: "The weekly eval run on main scored worse",
    nextStep:
      "Read which cases got worse and the changes merged since the run before, then start the fix build here, or cancel this ticket if the drop is expected. While Autopilot is on, it starts one fix build itself.",
  },
  // AI-866: one fresh build from main per ticket; a second time the PR is Andy's.
  fix_cap: {
    headline: "Fix tasks are used up for this PR",
    nextStep:
      "Close the PR and build fresh: one new build starts from the latest main with the failed checks' log ends. Or fix the PR's branch by hand; for review findings you judge not real, add the review's override label with your reason.",
  },
  main_red_fix: {
    headline: "Main is red and its fix task didn't start",
    nextStep:
      "Open main's failing check from the note, then start the fix build here, or fix main by hand.",
  },
  merge_failed: {
    headline: "Its PR couldn't merge",
    nextStep: "Read the note, then merge again once the PR is clean, or merge it yourself.",
  },
  merge_hold: {
    headline: "Its PR is green and only you merge it",
    nextStep: "Review the PR, then merge it yourself or send it back.",
  },
  night_report: {
    headline: "A night launch ended",
    nextStep: "Read the report on the timeline, then merge or rework its PR.",
  },
  night_skipped: {
    headline: "Left over from a night launch",
    nextStep: "Build it by hand once what it waits on is done.",
  },
  not_ready: {
    headline: "The ticket isn't ready to build",
    // AI-1045: Autopilot repairs these itself; Do all refines every one now.
    nextStep:
      "Autopilot refines it again on its own to fill what the Ready checklist misses. To refine every not-ready ticket now, use Do all on the inbox summary. If it still misses them, refine with Claude on the ticket and apply it.",
  },
  // History only (AI-769).
  plan_rejected: {
    headline: "You rejected its plan, before plan approval was removed",
    nextStep:
      "Start build: it plans itself first, and queues if no agent task slot is free. Or take the ticket over.",
  },
  // History only (AI-769: ticket plans were removed): a flag stored before still reads.
  // AI-899: such flags are cleared and their builds queued on their own (`LEGACY_PLAN_CAUSES`).
  plan_review: {
    headline: "Left over from plan approval, which was removed",
    nextStep:
      "Nothing to approve. Start build: it plans itself first, and queues if no agent task slot is free.",
  },
  platform_fix: {
    // AI-669: also a fix grouped from reported blockers, which waits for Andy on purpose.
    headline: "A platform fix waits for you to start its build",
    nextStep:
      "Read the note, then start the fix build here, or cancel the fix. Either way the tickets waiting on it start again on their own; one that can't comes back to you.",
  },
  platform_restart: {
    headline: "Its platform fix closed; the build didn't restart",
    nextStep: "Start the build here once the note's reason is settled.",
  },
  pr_closed: {
    headline: "Its PR was closed without merging",
    nextStep: "Start a build again, move the ticket back to Backlog, or cancel it.",
  },
  pr_unowned: {
    headline: "A PR no ticket owns has waited over a day",
    nextStep:
      "Do the note's recommended action on the PR (the button). Once the PR merges or closes, this ticket closes itself.",
  },
  // AI-879: the head's preview checks are used up; a new push gets new checks.
  preview_check_cap: {
    headline: "Preview checks are used up for this PR head",
    nextStep:
      "Open the PR and read the last preview check's result. A new push to the PR gets new checks and clears this flag; nothing else needs pressing.",
  },
  questions: {
    headline: "Questions wait for your answer",
    nextStep: "Answer them on the ticket or in the inbox.",
  },
  refine_cap: {
    headline: "Refine gave up on this ticket",
    nextStep:
      "Refine with Claude on the ticket to fill what the Ready checklist misses, then apply it.",
  },
  required_check_missing: {
    headline: "A required check never reported on its PR",
    nextStep:
      "Open the repository's branch rules and remove or rename the check no workflow runs; the merge check passes on its next read. If a workflow should have run it, re-run that workflow on the PR.",
  },
  review_no_pr: {
    headline: "In review with no PR, so nothing moves it on",
    nextStep:
      "If its work is done (findings on the timeline, follow-ups filed), move the ticket to Done; if not, move it back to In progress.",
  },
  stalled: {
    headline: "Its PR stalled and nothing moves it on its own",
    nextStep:
      "Open the PR and settle what holds it, as the note says: merge it, push a fix, or close it.",
  },
  start_failed: {
    headline: "A task couldn't start",
    nextStep:
      "Fix what the note names (often the project's model settings or the ticket's model pin), then start the task again from the ticket.",
  },
  // AI-866: the update from main starts again on its own once the 24 hours pass.
  sync_cap: {
    headline: "Update-from-main tasks are used up for today",
    nextStep:
      "Start an update from main to run one more update from main now, or wait: it starts again on its own once the 24-hour cap resets, and this flag clears. Or merge main into the PR by hand.",
  },
  sync_stopped: {
    headline: "Its PR conflicts with main and the update from main couldn't fix it",
    nextStep:
      "If main has since fixed what stopped it, start an update from main to try once more now. If not, open the PR, merge main into its branch, settle what the note names, then push. A new head gets an update from main again on its own.",
  },
  todo: {
    headline: "A step for you",
    nextStep: "Follow the steps in the ticket's description, then move it to Done.",
  },
  tolerance_lowered: {
    headline: "A weekly outcome number crossed its line, so the Tolerance was lowered",
    nextStep:
      "Read which number crossed its line. Restore sets the Tolerance back to what it was before; move the ticket to Done to keep the lower one. It is never loosened on its own. While Autopilot is on, it moves the row to Done itself, keeping the lower one; its Undo brings the row back.",
  },
  verify_cap: {
    headline: "Post-deploy checks ended without a verdict",
    nextStep: "Check the change by hand, then move the ticket to Done or back to In progress.",
  },
  verify_failed: {
    headline: "The post-deploy check failed it",
    nextStep:
      "Read the post-deploy check's report, then start a fix build (it gets the failed criteria), or move the ticket by hand.",
  },
  verifying_moved_by_hand: {
    headline: "Moved to Post-deploy check by hand, so no check looks at it",
    nextStep:
      "If the change is live, move the ticket to Done; if not, move it back to In progress.",
  },
  verifying_stuck: {
    headline: "Stuck in Post-deploy check for over 2 hours",
    nextStep:
      "Check the deploy and the post-deploy check. If the change is live, move the ticket to Done; if not, move it back to In progress.",
  },
};
