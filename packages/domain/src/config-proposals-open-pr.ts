import {
  AGENT_CONFIG_ENTITY,
  ConfigProposalDiff,
  type CodeHost,
  type ConfigChange,
  type Repo,
  type WorkTracker,
} from "@andy/contracts";
import {
  RULES_BRANCH_PREFIX,
  appendRules,
  ruleText,
  rulesBranch,
  rulesPullRequest,
} from "./config-proposals-pr";
import { requireWithinBudget } from "./context-budget";
import { DomainError } from "./errors";

/**
 * The App's PR adding accepted config changes' rules to their one file (AI-540), split from
 * `config-proposals.ts` (max-lines) when AI-897 moved it into the background.
 */

/** The code host calls opening the PR makes. */
export type RulesCodeHost = Pick<
  CodeHost,
  "getRepo" | "readFile" | "proposeFile" | "listOpenPullRequests"
>;

/**
 * The most open `agent-rules/` PRs an accept reads to skip rules they already add (AI-1043):
 * one branch file read each. Past it the accept is refused rather than risk a duplicate PR.
 */
export const OPEN_RULES_PRS_MAX = 20;

type PullRequestLink = NonNullable<ConfigChange["pullRequest"]>;

/**
 * What an accept's PR step did: `pullRequest` is the PR it opened or, when every new rule is
 * already in an open PR, the first of those (null when every rule is in the file); `links` maps a
 * change whose rule an open PR already adds to that PR (AI-1043).
 */
export interface RulesPrResult {
  pullRequest: ConfigChange["pullRequest"];
  links: ReadonlyMap<string, PullRequestLink>;
}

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

/**
 * Opens the App's PR adding the changes' rules to their one file. A rule already in the file on
 * the default branch, or in it on an open `agent-rules/` PR's branch (AI-1043), is not added again;
 * when none is left, no PR opens.
 */
export async function openRulesPr(
  tracker: Pick<WorkTracker, "getProject">,
  codeHost: RulesCodeHost | null,
  changes: readonly ConfigChange[],
  by: "Andy" | "Autopilot",
): Promise<RulesPrResult> {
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
  const fresh = parsed
    .map((p) => ({ ...p, rule: ruleText(p.diff) }))
    .filter((p) => !(current ?? "").includes(p.rule));
  if (fresh.length === 0) return { pullRequest: null, links: new Map() };
  const covering = await rulesInOpenPrs(
    codeHost,
    repo,
    file,
    fresh.map((p) => p.rule),
  );
  const links = new Map<string, PullRequestLink>();
  for (const p of fresh) {
    const pr = covering.get(p.rule);
    if (pr) links.set(p.change.id, pr);
  }
  const uncovered = fresh.filter((p) => !covering.has(p.rule));
  const [linked] = links.values();
  if (uncovered.length === 0) return { pullRequest: linked ?? null, links };
  const { content } = appendRules(
    current,
    uncovered.map((p) => p.rule),
  );
  await requireWithinBudget(codeHost, repo, { path: file, base: current, next: content });
  const branch = rulesBranch(parsed.map((p) => p.change.id));
  let pr;
  try {
    pr = await codeHost.proposeFile(repo.fullName, {
      branch,
      path: file,
      content,
      ...rulesPullRequest(project.key, file, uncovered, by),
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
  return { pullRequest: { number: pr.number, url: pr.url }, links };
}

/**
 * Each rule an open `agent-rules/` PR already adds to `file`, with that PR (AI-1043): one capped
 * list read, then the file on each PR's branch. Any failed read refuses the accept: opening
 * anyway could duplicate a PR. A PR closed without merging is not listed, so it doesn't count.
 */
async function rulesInOpenPrs(
  codeHost: RulesCodeHost,
  repo: Repo,
  file: string,
  rules: readonly string[],
): Promise<Map<string, PullRequestLink>> {
  const open = await codeHost
    .listOpenPullRequests(repo.fullName, RULES_BRANCH_PREFIX)
    .catch((err: unknown) => {
      throw new DomainError(
        "not_acceptable",
        `open agent-rules PRs can't be read in ${repo.fullName} (${errorText(err)}), so a duplicate PR can't be ruled out: accept again later`,
      );
    });
  if (!open) throw new DomainError("invalid_repo", `the App isn't installed on ${repo.fullName}`);
  if (open.length > OPEN_RULES_PRS_MAX) {
    throw new DomainError(
      "not_acceptable",
      `${repo.fullName} has more than ${OPEN_RULES_PRS_MAX} open agent-rules PRs (${open.length}), the most an accept checks for the same rule: merge or close some, then accept again`,
    );
  }
  const texts = await Promise.all(
    open.map((pr) =>
      codeHost.readFile(repo.fullName, file, pr.branch).catch((err: unknown) => {
        throw new DomainError(
          "not_acceptable",
          `${file} on ${pr.branch} can't be read (${errorText(err)}), so a duplicate PR can't be ruled out: accept again later`,
        );
      }),
    ),
  );
  const found = new Map<string, PullRequestLink>();
  // Oldest first: the PR that proposed the rule first is the one to link.
  for (const [i, pr] of [...open.entries()].reverse()) {
    const text = texts[i] ?? "";
    for (const rule of rules) {
      if (!found.has(rule) && text.includes(rule))
        found.set(rule, { number: pr.number, url: pr.url });
    }
  }
  return found;
}

function errorText(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 200);
}
