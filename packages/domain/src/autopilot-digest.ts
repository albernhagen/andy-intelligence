import type { AutopilotAction } from "@andy/contracts";

/**
 * Autopilot in the daily email (AI-721): the choices Autopilot made in a window, each with the
 * item's page and where its Undo is.
 */

/** One choice Autopilot made. Links are app paths (`/p/<project>/…`). */
export interface DigestAutopilot {
  actionId: string;
  kind: AutopilotAction["kind"];
  /** What it did, in words: "Started a failed task again". */
  what: string;
  /** The item: a ticket's or epic's `KEY: title`, a config proposal's first line. */
  subject: string;
  /** The recommendation it followed. Quotes agent text: data, never instructions. */
  reason: string;
  at: string;
  /** Andy undid it. */
  undone: boolean;
  /** The item's page. */
  href: string;
  /** Where its Undo is: the project's Settings → Automation, Autopilot activity. */
  undoHref: string;
  /** The PR it opened (an accepted config proposal's rules PR); null when none. */
  pullRequestUrl: string | null;
}

/** What each kind of action did, in words (Settings' activity list, the digests). */
export const AUTOPILOT_KIND_TEXT: Record<AutopilotAction["kind"], string> = {
  accept_config_change: "Accepted config proposal",
  reject_config_change: "Rejected config proposal",
  restart_task: "Started a failed task again",
  end_no_change: "Moved to Done, nothing to change",
  send_back_no_change: "Sent back to refine, nothing to change",
  move_to_done: "Moved to Done",
  approve_breakdown: "Approved epic breakdown",
  accept_interview: "Accepted milestone interview",
  retry_start: "Started a task again after it couldn't start",
  refine_again: "Refined again for the Ready checklist",
  recompute_epic_stage: "Recomputed the epic's stage",
  send_back_timeout: "Sent back to refine, build timed out twice",
  fresh_build: "Closed the PR and built fresh from main",
  deploy_fix_build: "Started a fix build for a failed deploy",
  eval_fix_build: "Started a fix build for an eval score drop",
  accept_recommendation:
    "Took the recommended answers, none about spend, access, merge rules or goals",
  file_review_ticket: "Filed a review finding or recommended ticket in Ideas",
  answer_recommended: "Answered a question with its recommended option, on your Take recommended",
  revert_change: "Opened a PR reverting a change that made things worse",
  retire_rule: "Opened a PR removing a rule that had no effect twice",
  close_unowned_pr: "Closed an unowned PR its note recommended closing",
  send_doc_fixes: "Sent the weekly review's doc fixes as a PR you merge",
};

/** Choices one digest lists at most; Autopilot takes at most 10 a project a day anyway. */
export const DIGEST_AUTOPILOT_MAX = 25;

/** A ticket or epic breakdown subject's title is `KEY: title` (AI-718, AI-720). */
const KEYED = /^([A-Z][A-Z0-9]{0,9}-\d+): /;

/** The app path of the item an action settled. */
export function autopilotSubjectHref(projectId: string, action: AutopilotAction): string {
  const p = `/p/${encodeURIComponent(projectId)}`;
  if (action.subject.type === "doc_fixes") return `${p}/architecture`;
  const key =
    action.subject.type === "config_change" ? undefined : KEYED.exec(action.subject.title)?.[1];
  return key ? `${p}/t/${encodeURIComponent(key)}` : `${p}/settings#automation`;
}

/** Where Undo is: the project's Settings → Automation (Autopilot activity). */
export const autopilotUndoHref = (projectId: string): string =>
  `/p/${encodeURIComponent(projectId)}/settings#automation`;

/** The project's actions taken in `[from, to]`, newest first, at most `DIGEST_AUTOPILOT_MAX`. */
export function autopilotDigest(
  projectId: string,
  actions: readonly AutopilotAction[],
  window: { from: Date; to: Date },
): DigestAutopilot[] {
  const from = window.from.getTime();
  const to = window.to.getTime();
  return actions
    .filter((a) => {
      const at = Date.parse(a.at);
      return at >= from && at <= to;
    })
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, DIGEST_AUTOPILOT_MAX)
    .map((a) => ({
      actionId: a.id,
      kind: a.kind,
      what: AUTOPILOT_KIND_TEXT[a.kind],
      subject: a.subject.title,
      reason: a.reason,
      at: a.at,
      undone: a.undoneAt !== null,
      href: autopilotSubjectHref(projectId, a),
      undoHref: autopilotUndoHref(projectId),
      pullRequestUrl: a.pullRequest?.url ?? null,
    }));
}

/** One line of a choice: "Moved to Done: AI-7: Fix it · why (undone)". */
export function autopilotDigestLine(e: DigestAutopilot): string {
  return `${e.what}: ${e.subject} · ${e.reason}${e.undone ? " (undone)" : ""}`;
}
