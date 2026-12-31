#!/usr/bin/env node
// The project's merge mode as a risk file (AI-1466, ADR-0735). Merge mode is Andy's choice of who
// reads a PR before it merges, so it also decides whether "PRs merge without Andy reading them" is
// an accepted risk. The system security review writes that one risk from the setting itself, never
// from its agent: a mode that merges without him records it `accepted`; `manual` records what the
// setting can't stop, a session merging with his GitHub sign-in, as `open`.
//
// Usage (env MERGE_MODE: manual | low-risk | all-clean, anything else is "not known"):
//   node scripts/review-merge-choice.mjs explain         prints what the review's agent is told
//   node scripts/review-merge-choice.mjs write <repo>    writes the risk file; not known: leaves it
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { RISKS_DIR } from "./risks.mjs";

export const MERGE_CHOICE_RISK = "R-AI-1466";
export const MERGE_CHOICE_FILE = `${RISKS_DIR}/${MERGE_CHOICE_RISK}.md`;

const SETTING = "Project settings → Automation → Merge mode";
/** Each mode's name on the settings page, and which clean PRs still wait for Andy in it. */
const MODES = {
  manual: { name: "Manual" },
  "low-risk": {
    name: "Low risk",
    waits:
      "PRs that change a high-risk or owner-merge file (Dependabot's small npm updates change package files and still merge)",
  },
  "all-clean": { name: "Merge when green", waits: "PRs that change an owner-merge file" },
};

const known = (mode) => (Object.hasOwn(MODES, mode ?? "") ? MODES[mode] : null);

/** The risk file for a mode, or null when the mode isn't known. */
export function mergeChoiceRisk(mode) {
  const m = known(mode);
  if (!m) return null;
  const [status, risk, mitigation] = m.waits
    ? [
        "accepted",
        `PRs reach the default branch without Andy reading them. The project's merge mode is ${m.name}: the platform merges a PR once every required check passes, so a harmful change that gets past the checks and both reviews lands unread. Docs-only PRs and small npm updates skip the reviews. A Claude session that holds Andy's GitHub sign-in could also merge a PR directly, without the platform, even one that changes an owner-merge file.`,
        `Accepted by Andy's choice of merge mode (${SETTING}). On the platform's own merge routes these still wait for him: ${m.waits}. To read every PR first, pick Manual there.`,
      ]
    : [
        "open",
        "A Claude session that holds Andy's GitHub sign-in could merge a PR directly, although Andy chose to read every PR first. The platform itself merges nothing here (merge mode Manual, or none saved), but GitHub can't tell that session from Andy.",
        `Sessions are told never to merge with that sign-in, and nothing enforces it. This stays open while the mode is Manual, because the setting can't show whether sessions still have such a sign-in. Dismiss the finding with a reason (for example, that they no longer have one), or pick a mode that merges without Andy (${SETTING}).`,
      ];
  return `---
id: ${MERGE_CHOICE_RISK}
severity: high
status: ${status}
owner: Andy
---

# ${MERGE_CHOICE_RISK}

**Risk:** ${risk}

**Mitigation / next step:** ${mitigation} The system security review writes this file from the setting on every run, so an edit here doesn't last.
`;
}

/** What the review's agent is told about the choice. */
export function mergeChoiceText(mode) {
  const m = known(mode);
  if (!m) {
    return `Merge mode: not known (the control plane didn't answer). CI leaves ${MERGE_CHOICE_FILE} as it is and drops any edit you make to it. Leave every other risk about PRs merging unread as it is too: close none, add none. Say in the summary that the merge mode couldn't be read.\n`;
  }
  const file = `CI writes ${MERGE_CHOICE_FILE} from the setting after you finish: don't edit it or raise the same risk again, and close a risk that says only this, naming it. Do raise a way to merge that ignores the merge mode.`;
  return m.waits
    ? `Merge mode: ${m.name}. Andy accepts that PRs merge without him reading them, by the platform or by a session holding his GitHub sign-in. On the platform's routes these must still wait for him: ${m.waits}. ${file}\n`
    : `Merge mode: ${m.name}. Andy reads every PR before it merges, so the platform must merge none on its own. That file raises only that a session holding his GitHub sign-in could merge directly; count it in open_high_or_critical. ${file}\n`;
}

/** Runs one command; returns the exit code. */
export function main([command, repo], mode) {
  if (command === "explain") {
    process.stdout.write(mergeChoiceText(mode));
    return 0;
  }
  if (command === "write" && repo) {
    const text = mergeChoiceRisk(mode);
    if (text === null) {
      process.stdout.write(`merge mode not known: ${MERGE_CHOICE_FILE} left as it is\n`);
      return 0;
    }
    const file = join(repo, MERGE_CHOICE_FILE);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    process.stdout.write(`${MERGE_CHOICE_FILE} written for merge mode ${mode}\n`);
    return 0;
  }
  process.stderr.write("usage: MERGE_MODE=<mode> review-merge-choice.mjs explain | write <repo>\n");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2), process.env.MERGE_MODE));
}
