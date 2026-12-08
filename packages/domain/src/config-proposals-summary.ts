import type { ConfigChangeScope, ConfigProposalDiff } from "@andy/contracts";
import { findingRule } from "./config-proposals-impact";
import { ruleText } from "./config-proposals-pr";
import { CAUSE_TEXT } from "./config-proposals-tasks";

/**
 * What a config proposal changes, in one plain line (AI-680): the file, the exact rule it adds,
 * and what Accept does. It leads the Inbox card and MCP `list_config_changes`, so Andy can tell
 * what he is deciding without opening the proposed text. Fixed text only: the rule is the
 * system's own per kind or cause, never the reviewer's examples.
 */

/**
 * The rule text a proposal adds, without its heading, evidence or examples: read from the stored
 * text (a refresh keeps it, so this is what Accept writes), after its evidence sentence "… (PRs
 * or tickets). "; the kind's or cause's fixed rule when the text has another shape.
 */
export function proposalRule(diff: ConfigProposalDiff): string {
  const body = ruleText(diff)
    .replace(/^#.*\n+/, "")
    .trim();
  const rule = /\)\. (.+)$/s.exec(body)?.[1]?.trim();
  if (rule) return rule;
  return diff.source === "agent_tasks" ? CAUSE_TEXT[diff.cause].rule : findingRule(diff.kind);
}

/**
 * `where` names the project's repo when known ("albernhagen/medi"); a findings proposal falls
 * back to its first PR's repo, a task proposal to "the project's repo".
 */
export function proposalChange(
  diff: ConfigProposalDiff,
  scope: ConfigChangeScope,
  where?: string | null,
): string {
  const fromPulls = diff.source === "agent_tasks" ? undefined : diff.pulls[0]?.repo;
  const repo = where ?? fromPulls ?? "the project's repo";
  const rule = proposalRule(diff).replace(/\.$/, "");
  if (scope === "platform") {
    return `Proposes a platform rule for ${diff.file}: ${rule}. Accepting files a "Platform feedback" ticket in project AI with it; nothing changes in ${repo}.`;
  }
  return `Adds a rule to ${diff.file}: ${rule}. Accepting opens a PR in ${repo} with that text, for you to merge.`;
}
