import { BASELINE_SOURCE } from "./registration";

/** AI-577: the source's own ruleset files; a merged change to one asks Andy to apply it. */
export const SOURCE_RULESET_FILE = /^platform\/baseline\/github\/ruleset-[a-z-]+\.json$/;
/** No sha in it: one open ticket however many ruleset changes merge before Andy applies them. */
export const SOURCE_NEEDS_YOU_TITLE = "Apply andy-intelligence's changed ruleset";
const SOURCE_RULES_URL = `https://github.com/${BASELINE_SOURCE}/settings/rules`;

/** The ticket's description: the commands at this merge, and the web steps (AI-577, AI-945). */
export function sourceRulesetSteps(pr: { number: number; mergeSha: string }): string {
  const cli = `npx -y github:${BASELINE_SOURCE}#${pr.mergeSha}`;
  return [
    // AI-945: main requires the App's `task-evals` check; without Checks write nothing posts it.
    `**First:** check that recent PRs show a \`task-evals\` check. If none do, grant the App **Checks: Read and write** first (runbook \`docs/runbooks/github-app.md\` §13): applying without it blocks every PR.\n\nPR #${pr.number} changed the platform ruleset (merge \`${pr.mergeSha.slice(0, 7)}\`). Managed repos get it automatically when their platform files update PR merges; ${BASELINE_SOURCE}'s own rules stay yours to apply (ADR-0173). Runbook: \`docs/runbooks/onboard-a-repo.md\` §1a.\n\n**From the web:** on [the rulesets page](${SOURCE_RULES_URL}), edit **protect-main** so it matches [\`ruleset-main.json\` at this merge](https://github.com/${BASELINE_SOURCE}/blob/${pr.mergeSha}/platform/baseline/github/ruleset-main.json) (a required check's source app is its \`integration_id\`), and save. **Or** run, from any folder:`,
    "",
    "```bash",
    `${cli} apply ${BASELINE_SOURCE} --dry-run   # differences only in the ruleset; anything else: stop`,
    `${cli} apply ${BASELINE_SOURCE}`,
    `${cli} check ${BASELINE_SOURCE} --only ruleset   # exit 0`,
    "```",
    "",
    `Check it on [the rulesets page](${SOURCE_RULES_URL}), then move this ticket to Done.`,
  ].join("\n");
}
