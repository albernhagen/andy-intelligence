// The Needs-you box's action and links (AI-533, AI-505), read from each kind's rules (AI-1398).
import { spentFixCap } from "../fresh-build-marks";
import { CAUSE_RULES } from "./cause-rules";
import { failedTaskAction } from "./failed-tasks";
import { DEPLOY_RUN_LINK_LABEL, startRefusalAction } from "./platform";
import { branchRulesAction, PR_LINK_CAUSES, prAction } from "./pr-merge";
import { refineChatAction } from "./questions";
import type { NeedsYouAction, NeedsYouAdvice, NeedsYouLink } from "./types";

/**
 * The one primary action for the advice (AI-533), or null: open questions are
 * their own ask, and a cause on the PR has none until its PR is known. `pr`: the ticket's newest
 * linked PR (`linkedPullRequest`). The web box, the inbox and MCP `status` read the same action.
 */
export function needsYouAction(
  advice: NeedsYouAdvice,
  pr: { number: number; url: string } | null,
): NeedsYouAction | null {
  if (advice.kind !== "system") return failedTaskAction({ ...advice, kind: advice.kind });
  const cause = advice.cause;
  if (!cause) return null;
  const refused = startRefusalAction({ ...advice, cause });
  if (refused) return refused;
  // AI-866: a spent fresh build leaves the PR to Andy.
  const rule = spentFixCap(cause, advice.reason)
    ? ({ kind: "pr" } as const)
    : CAUSE_RULES[cause].action;
  switch (rule.kind) {
    case "ask":
      return null;
    case "move":
      return { kind: "move", to: "done", label: "Move to Done" };
    case "pr":
      return prAction(advice, pr);
    case "branch_rules":
      return branchRulesAction(rule.label, pr);
    case "refine_chat":
      return refineChatAction(advice, rule);
    default:
      return rule;
  }
}

/** Whether its links need the ticket's PR: read the history only then. */
export function adviceNeedsPr(advice: NeedsYouAdvice): boolean {
  const cause = advice.cause;
  return cause !== null && (CAUSE_RULES[cause].action.kind === "pr" || PR_LINK_CAUSES.has(cause));
}

/**
 * Where Andy settles it (AI-505): the ticket's PR for a cause that lives on the PR, or a failed
 * fix task's PR (AI-1390), then the failed task's log. `pr`: the ticket's newest linked PR
 * (`linkedPullRequest`), or null.
 */
export function needsYouLinks(
  advice: NeedsYouAdvice,
  pr: { number: number; url: string } | null,
): NeedsYouLink[] {
  const links: NeedsYouLink[] = [];
  if (pr && adviceNeedsPr(advice)) {
    links.push({ label: `Open PR #${pr.number}`, url: pr.url });
  }
  if (advice.fixPr) links.push(advice.fixPr);
  if (advice.logUrl?.startsWith("https://")) {
    const label = advice.cause === "deploy_failed" ? DEPLOY_RUN_LINK_LABEL : "Task log";
    links.push({ label, url: advice.logUrl });
  }
  return links;
}
