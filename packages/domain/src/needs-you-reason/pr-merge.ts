// PR and merge causes (AI-1398): a pull request that failed to merge, waits for Andy's merge,
// stalled, lost its owner, or used up its fix or update caps. Their rules and the PR's links.
import type { NeedsYouCause, Ticket } from "@andy/contracts";
import { unownedAction } from "../unowned-recommend";
import type { CauseRules, NeedsYouAction, NeedsYouAdvice } from "./types";

/** Causes settled on the ticket's pull request (its link leads the box), besides `pr` actions. */
export const PR_LINK_CAUSES: ReadonlySet<NeedsYouCause> = new Set([
  "pr_closed",
  "fix_cap",
  "sync_cap",
  "sync_stopped",
  "required_check_missing",
]);

/** A GitHub PR's URL, for its repository's branch rules page (AI-994). */
const GITHUB_PR = /^(https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/\d+$/;

/** The repository's branch rules page, from its PR's URL; null for any other URL. */
export function branchRulesUrl(prUrl: string): string | null {
  const m = GITHUB_PR.exec(prUrl);
  return m ? `${m[1]}/settings/rules` : null;
}

/** The `sync_cap` (AI-658) and `sync_stopped` (AI-1529) flags' button. */
export const UPDATE_START_LABEL = "Start an update from main";

/**
 * AI-872: a flag whose only ask is a merge Andy makes himself (`merge_hold`, a PR the gate holds
 * for a protected path). The inbox lists that PR under To merge instead, so the flag is no
 * Needs-you row and isn't counted. Open questions replace the reason, so they still show.
 */
export function onlyToMerge(ticket: Pick<Ticket, "needsYouReason">): boolean {
  const reason = ticket.needsYouReason;
  return reason?.kind === "system" && reason.cause === "merge_hold";
}

/** A `pr` cause's action, once its PR is known (AI-533). */
export function prAction(
  advice: NeedsYouAdvice,
  pr: { number: number; url: string } | null,
): NeedsYouAction | null {
  if (!pr) return null;
  // AI-993: an unowned PR's note names one recommended action; its button does it.
  if (advice.cause === "pr_unowned") return unownedAction(advice.reason, pr);
  return { kind: "link", label: `Open PR #${pr.number}`, url: pr.url };
}

/** A `branch_rules` cause's action (AI-994): the PR's branch rules page, else the PR itself. */
export function branchRulesAction(
  label: string,
  pr: { number: number; url: string } | null,
): NeedsYouAction | null {
  const url = pr ? branchRulesUrl(pr.url) : null;
  if (url) return { kind: "link", label, url };
  return pr ? { kind: "link", label: `Open PR #${pr.number}`, url: pr.url } : null;
}

/** PR and merge causes' rules (AI-656): see `CAUSE_RULES`. */
export const PR_MERGE_RULES = {
  // AI-730: the fix's own build carries what settles it, like a red main's.
  bot_pr_fix: {
    action: { kind: "start", step: "build", label: "Start fix build" },
    restart: "helps",
    group: "failed",
  },
  merge_failed: { action: { kind: "pr" }, restart: "none", group: "act" },
  merge_hold: { action: { kind: "pr" }, restart: "none", group: "merge" },
  night_report: { action: { kind: "pr" }, restart: "none", group: "act" },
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
  // AI-994: a stale check name in the branch rules; a fix task or re-run can't make it report.
  required_check_missing: {
    action: { kind: "branch_rules", label: "Open the branch rules" },
    restart: "none",
    group: "act",
  },
  // AI-988: a stalled PR no automatic step can move; the PR is where it is settled.
  stalled: { action: { kind: "pr" }, restart: "none", group: "act" },
  // AI-658: Andy's own start needs no cap (ADR-0191): one more update from main on the PR.
  sync_cap: {
    action: { kind: "update_start", label: UPDATE_START_LABEL },
    restart: "may_repeat",
    group: "failed",
  },
  // AI-1529: helps once main fixed what stopped it; the PR's link stays beside the button.
  sync_stopped: {
    action: { kind: "update_start", label: UPDATE_START_LABEL },
    restart: "may_repeat",
    group: "act",
  },
} satisfies CauseRules;
