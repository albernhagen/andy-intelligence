import {
  AGENT_CONFIG_ENTITY,
  ConfigProposalDiff,
  type CodeHost,
  type ConfigChange,
  type WorkTracker,
} from "@andy/contracts";
import { appendRules, ruleText, rulesBranch, rulesPullRequest } from "./config-proposals-pr";
import { requireWithinBudget } from "./context-budget";
import { DomainError } from "./errors";

/**
 * The App's PR adding accepted config changes' rules to their one file (AI-540), split from
 * `config-proposals.ts` (max-lines) when AI-897 moved it into the background.
 */

/** The code host calls opening the PR makes. */
export type RulesCodeHost = Pick<CodeHost, "getRepo" | "readFile" | "proposeFile">;

/** The kind of every finding that matches no known one; it teaches no rule. */
export const CATCH_ALL_KIND = "other";

/**
 * Each change with its parsed diff, all for one file: the refusals that need no GitHub call,
 * so an accept is refused before it is queued.
 */
export function rulesOf(changes: readonly ConfigChange[]) {
  const parsed = changes.map((change) => {
    const diff = ConfigProposalDiff.safeParse(change.diff);
    if (change.entity !== AGENT_CONFIG_ENTITY || !diff.success) {
      throw new DomainError("invalid_field", `config change ${change.id} proposes no file text`);
    }
    // A pending catch-all proposal from before AI-540 teaches no rule: reject it instead.
    if (diff.data.kind === CATCH_ALL_KIND) {
      throw new DomainError("invalid_field", `kind ${CATCH_ALL_KIND} makes no rule: reject it`);
    }
    return { change, diff: diff.data };
  });
  const [first] = parsed;
  if (!first) throw new DomainError("invalid_field", "no config change named");
  const file = first.diff.file;
  if (parsed.some((p) => p.diff.file !== file)) {
    throw new DomainError("invalid_field", "Accept all covers changes to one file");
  }
  return { parsed, first, file };
}

/** Opens the App's PR adding the changes' rules to their one file; null when none is new. */
export async function openRulesPr(
  tracker: Pick<WorkTracker, "getProject">,
  codeHost: RulesCodeHost | null,
  changes: readonly ConfigChange[],
  by: "Andy" | "Autopilot",
): Promise<ConfigChange["pullRequest"]> {
  const { parsed, first, file } = rulesOf(changes);
  if (!codeHost) throw new DomainError("code_host_unavailable", "GitHub isn't connected");
  const project = first.change.projectId ? await tracker.getProject(first.change.projectId) : null;
  if (!project) throw new DomainError("invalid_reference", "the change's project is gone");
  const repoName = project.repos[0];
  const repo = repoName ? await codeHost.getRepo(repoName) : null;
  if (!repo) {
    throw new DomainError("invalid_repo", `project ${project.key} has no repo with the App`);
  }
  const current = await codeHost.readFile(repo.fullName, file, repo.defaultBranch);
  const { content, added } = appendRules(
    current,
    parsed.map((p) => ruleText(p.diff)),
  );
  if (added.length === 0) return null;
  await requireWithinBudget(codeHost, repo, { path: file, base: current, next: content });
  const branch = rulesBranch(parsed.map((p) => p.change.id));
  let pr;
  try {
    pr = await codeHost.proposeFile(repo.fullName, {
      branch,
      path: file,
      content,
      ...rulesPullRequest(project.key, file, parsed, by),
    });
  } catch (err) {
    // Only the host's branch-exists answer (422 "Reference already exists", as the baseline
    // PR); any other refusal, a 422 included, is thrown as it is.
    if (/already exists/i.test((err as { message?: string }).message ?? "")) {
      throw new DomainError(
        "not_acceptable",
        `branch ${branch} already exists in ${repo.fullName}: its PR is open, or was closed without deleting the branch`,
      );
    }
    throw err;
  }
  if (!pr) throw new DomainError("invalid_repo", `the App isn't installed on ${repo.fullName}`);
  return { number: pr.number, url: pr.url };
}
