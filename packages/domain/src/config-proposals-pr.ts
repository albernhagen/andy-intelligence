import { appPrBody } from "./app-pr-note";
import type { ConfigChange, ConfigProposalDiff, FileProposal } from "@andy/contracts";

/**
 * The PR an accepted config proposal opens (AI-540): the App appends each accepted rule to its
 * target file on a new branch and opens one PR. `AGENTS.md` is a owner-merge file (ADR-0124), so the PR
 * waits for Andy's merge in every merge mode. Only system-written text goes into the file: a
 * review-findings proposal's examples (reviewer titles, untrusted) are left out of the file and
 * the PR body; they stay on the inbox card.
 */

/** The heading that starts a findings proposal's examples block (`config-proposals.ts`). */
export const EXAMPLES_HEADING = "Examples (reviewer text, unverified):";

/** The branch prefix of these PRs; the rest comes from the batch's ids (`rulesBranch`). */
export const RULES_BRANCH_PREFIX = "agent-rules/";

/** The text an accepted change adds to its file: the proposal without its examples. */
export function ruleText(diff: ConfigProposalDiff): string {
  if (diff.source === "agent_tasks") return diff.proposedText.trim();
  const at = diff.proposedText.indexOf(EXAMPLES_HEADING);
  return (at === -1 ? diff.proposedText : diff.proposedText.slice(0, at)).trim();
}

/**
 * The file with each rule appended after a blank line, skipping a rule whose text is already in
 * it (a re-accept after a merged PR adds nothing twice). `added` lists the rules appended.
 */
export function appendRules(
  current: string | null,
  rules: readonly string[],
): { content: string; added: string[] } {
  let content = current ?? "";
  const added: string[] = [];
  for (const rule of rules) {
    if (content.includes(rule)) continue;
    content = content.trim().length === 0 ? `${rule}\n` : `${content.trimEnd()}\n\n${rule}\n`;
    added.push(rule);
  }
  return { content, added };
}

/**
 * The file with `rule` taken out, as `appendRules` added it (AI-947: a rule retired or reverted),
 * the blank line before it too; null when the rule isn't in the file as a block of its own. The
 * rule must start the file or follow a blank line, and end the file or come before one, so text
 * inside a longer rule or a paragraph is never cut. The last such block wins (`appendRules`
 * appends).
 */
export function removeRule(current: string, rule: string): string | null {
  if (rule.length === 0) return null;
  let at = current.lastIndexOf(rule);
  while (at !== -1) {
    const before = current.slice(0, at);
    const after = current.slice(at + rule.length);
    if ((at === 0 || /\n[ \t]*\n$/.test(before)) && /^(\s*$|[ \t]*\n[ \t]*\n)/.test(after)) {
      const head = before.replace(/\s+$/, "");
      const tail = after.replace(/^\s+/, "");
      if (head.length === 0) return tail;
      return tail.length === 0 ? `${head}\n` : `${head}\n\n${tail}`;
    }
    at = at === 0 ? -1 : current.lastIndexOf(rule, at - 1);
  }
  return null;
}

/**
 * A branch name from the batch's change ids, within `FileProposal.branch`'s pattern: the first
 * id (sorted) plus a hash of all, so the same batch retried is refused (branch exists) while a
 * different batch sharing a first id still gets its own branch.
 */
export function rulesBranch(changeIds: readonly string[]): string {
  const ids = [...changeIds].sort();
  const head = (ids[0] ?? "change")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^-+/, "")
    .slice(0, 40);
  return `${RULES_BRANCH_PREFIX}${head || "change"}-${fnv1a(ids.join(","))}`;
}

/**
 * The branch prefix of a retire or revert PR for a rule (AI-947). The unowned-PR rule skips these
 * branches, so they are never offered to the merge queue: Andy merges them.
 */
export const RETIRE_BRANCH_PREFIX = "rules-retire/";

/** The branch of a retire or revert PR for a rule's change record (AI-947), one per record. */
export function retireBranch(recordId: string): string {
  const head = recordId
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 40);
  return `${RETIRE_BRANCH_PREFIX}${head}-${fnv1a(recordId)}`;
}

/** 32-bit FNV-1a as 8 hex digits: a short, stable name part (not a security check). */
function fnv1a(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The PR's title, commit message and body: kinds, reasons and evidence refs only. */
export function rulesPullRequest(
  projectKey: string,
  file: string,
  changes: readonly { change: ConfigChange; diff: ConfigProposalDiff }[],
  /** Who accepted (AI-717): Andy, or Autopilot on his standing choice. */
  by: "Andy" | "Autopilot" = "Andy",
): Pick<FileProposal, "title" | "message" | "body"> {
  const kinds = changes.map((c) => `\`${c.diff.kind}\``).join(", ");
  const title =
    changes.length === 1 && changes[0]
      ? `${projectKey}: Add the ${changes[0].diff.kind} rule to ${file}`
      : `${projectKey}: Add ${changes.length} rules to ${file}`;
  const lines = changes.map(({ diff }) =>
    diff.source === "agent_tasks"
      ? `- \`${diff.kind}\`: repeated on ${diff.tasks.length} agent tasks.`
      : `- \`${diff.kind}\`: flagged on ${diff.pulls.length} PRs (${diff.pulls
          .slice(0, 5)
          .map((p) => `${p.repo}#${p.number}`)
          .join(", ")}).`,
  );
  const summary = [
    `${by === "Andy" ? "Andy accepted" : "Autopilot accepted, by its recommendation,"} ${changes.length === 1 ? "this config proposal" : "these config proposals"} in the inbox (AI-540, ADR-0097): the App adds ${kinds} to \`${file}\`.`,
    "",
    ...lines,
    "",
    `\`${file}\` is an owner-merge file (ADR-0124): Andy merges this PR; nothing merges it on its own. Edit the wording here before merging if needed.`,
  ]
    .join("\n")
    .slice(0, 2000);
  const body = appPrBody(
    {
      whatChanged: `${file} gets ${changes.length === 1 ? "one rule" : `${changes.length} rules`} from review findings that kept repeating.`,
      howItWorks:
        by === "Andy"
          ? "Andy accepted the config proposal in the inbox; the App appended the rule text to the file and opened this PR."
          : "Autopilot accepted the config proposal by its recommendation; the App appended the rule text to the file and opened this PR.",
      risks:
        "Agent rules only, no code: agents and review agents follow the new rule from the next run, so a rule worded too broadly raises wrong findings until edited.",
      howVerified:
        "Each rule comes from the evidence listed in the summary. This repo's checks run on this PR; Andy reads the wording before merging.",
    },
    summary,
  );
  return { title: title.slice(0, 200), message: title.slice(0, 200), body };
}
