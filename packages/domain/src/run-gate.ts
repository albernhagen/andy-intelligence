import type { CodeHost, CommitRange, PullRequest, WorkflowRun } from "@andy/contracts";
import { CODEOWNERS_PATHS, codeownersGlobs, expandBraces, globToRegExp } from "./gate";

/**
 * AI-1113 (ADR-0596): the secrets check. A workflow job that names a gated environment waits until the
 * control plane answers; the answer decides whether the job may read that environment's secrets.
 * It approves only a run whose files nobody could have changed without Andy's merge in a way that
 * matters: a run on the default branch's own commits, or a run on an open, same-repo PR into the
 * default branch whose changes touch no protected path. Every other case, and every failed or
 * partial read, refuses.
 *
 * The changed files come from a compare of the default branch with the run's own commit, not from
 * the PR's file list: that list follows the PR's head, which can move while the gate reads it.
 */

/**
 * Always protected for the secrets check, even if a repo's CODEOWNERS leaves them out: a workflow file
 * decides what a run does with its secrets, and CODEOWNERS decides what else is protected.
 */
export const RUN_GATE_FLOOR = [".github/**", "**/CODEOWNERS"];

/**
 * The only environments the secrets check may approve: the executor's `agent` environment and the
 * review agents' `review` environment (AI-1114), which hold only the Claude token. Any other
 * environment that lists the App (deploy credentials, say) is refused, so it can't inherit a
 * rule built for review tokens.
 */
export const GATED_ENVIRONMENTS = ["agent", "review"];

/** Triggers whose run on the default branch uses only that branch's own files. */
export const DEFAULT_BRANCH_TRIGGERS = ["push", "workflow_dispatch", "schedule"];

/** Most PRs one secrets check reads; the host lists the PRs whose head is the run's commit. */
export const MAX_GATED_PRS = 5;

export interface RunGateFacts {
  repo: string;
  environment: string;
  defaultBranch: string;
  run: WorkflowRun;
  /** The PRs the request names, each read again from the host. */
  prs: PullRequest[];
  /** Protected globs from the default branch's CODEOWNERS (never a PR's copy). */
  codeowners: string[];
  /** A CODEOWNERS file was read on the default branch; without one, PR runs are refused. */
  codeownersFound: boolean;
  /** Compare of the default branch with the run's commit (`default...headSha`); null when unread. */
  range: CommitRange | null;
}

export interface RunGateDecision {
  approved: boolean;
  /** One plain line for the run's page: only paths, numbers and our own words, no PR text. */
  reason: string;
}

const refuse = (reason: string): RunGateDecision => ({ approved: false, reason });

/** Changed paths (old names of renames included) that the secrets check protects. */
export function runGateProtected(paths: string[], codeowners: string[]): string[] {
  // Brace-expanded like the merge check's `protectedFiles`, so the two never disagree.
  const res = [...RUN_GATE_FLOOR, ...codeowners].flatMap(expandBraces).map(globToRegExp);
  return [...new Set(paths.filter((p) => res.some((re) => re.test(p))))];
}

function judgeDefaultBranchRun(facts: RunGateFacts): RunGateDecision {
  const { run, range } = facts;
  if (run.headBranch !== facts.defaultBranch)
    return refuse("The run is on a branch with no open PR from this repository.");
  if (!DEFAULT_BRANCH_TRIGGERS.includes(run.trigger))
    return refuse(`A ${run.trigger} run on the default branch isn't let through.`);
  if (!range || (range.status !== "identical" && range.status !== "behind"))
    return refuse("The run's commit isn't on the default branch.");
  return { approved: true, reason: "The run uses the default branch's own files." };
}

function judgePr(facts: RunGateFacts, pr: PullRequest): RunGateDecision | null {
  const { run } = facts;
  if (pr.fromFork) return refuse(`PR #${pr.number} comes from a fork.`);
  if (pr.state !== "open") return refuse(`PR #${pr.number} isn't open.`);
  if (!pr.intoDefaultBranch || pr.baseRef !== facts.defaultBranch)
    return refuse(`PR #${pr.number} doesn't target the default branch.`);
  if (pr.headSha !== run.headSha || pr.headRef !== run.headBranch)
    return refuse(`PR #${pr.number}'s head isn't the run's commit; a newer run will ask again.`);
  return null;
}

/** the secrets check's answer from facts already read. Pure. */
export function decideRunGate(facts: RunGateFacts): RunGateDecision {
  const { run, repo, range } = facts;
  if (!GATED_ENVIRONMENTS.includes(facts.environment))
    return refuse(`Environment ${facts.environment} isn't one the secrets check approves.`);
  if (!run.headRepo || run.headRepo.toLowerCase() !== repo.toLowerCase())
    return refuse("The run's code comes from another repository.");
  if (facts.prs.length > MAX_GATED_PRS) return refuse("The run names too many PRs.");
  if (facts.prs.length === 0) return judgeDefaultBranchRun(facts);
  for (const pr of facts.prs) {
    const refused = judgePr(facts, pr);
    if (refused) return refused;
  }
  const numbers = facts.prs.map((p) => `#${p.number}`).join(", ");
  if (!facts.codeownersFound)
    return refuse("The default branch has no CODEOWNERS, so protected paths are unknown.");
  if (!range?.files) return refuse(`The files PR ${numbers} changes couldn't be read.`);
  if (!range.files.complete)
    return refuse(`PR ${numbers} changes more files than can be listed, so none is trusted.`);
  const hit = runGateProtected(range.files.items, facts.codeowners);
  if (hit.length > 0) {
    const more = hit.length > 5 ? ` and ${hit.length - 5} more` : "";
    return refuse(`PR ${numbers} changes protected paths (${hit.slice(0, 5).join(", ")}${more}).`);
  }
  return { approved: true, reason: `PR ${numbers} changes no protected path.` };
}

export interface RunGateRequest {
  repo: string;
  runId: string;
  environment: string;
  /** PR numbers the request named; each is read again from the host before it counts. */
  prNumbers: number[];
}

/** Reads the facts for a request and decides; any failed read refuses. Never throws. */
export async function judgeRunGate(
  host: CodeHost,
  request: RunGateRequest,
): Promise<RunGateDecision> {
  try {
    const [repo, run] = await Promise.all([
      host.getRepo(request.repo),
      host.getWorkflowRun(request.repo, request.runId),
    ]);
    if (!repo || !run) return refuse("The run or its repository couldn't be read.");
    const numbers = [...new Set(request.prNumbers)];
    if (numbers.length > MAX_GATED_PRS) return refuse("The run names too many PRs.");
    const prs: PullRequest[] = [];
    for (const n of numbers) {
      const pr = await host.getPullRequest(repo.fullName, n);
      if (!pr) return refuse(`PR #${n} couldn't be read.`);
      prs.push(pr);
    }
    const [range, texts] = await Promise.all([
      host.listCommitsBetween(repo.fullName, repo.defaultBranch, run.headSha),
      // The default branch's CODEOWNERS: a PR can't unprotect a path by editing its own copy.
      Promise.all(CODEOWNERS_PATHS.map((p) => host.readFile(repo.fullName, p, repo.defaultBranch))),
    ]);
    const codeowners = texts.flatMap((t) => (t === null ? [] : codeownersGlobs(t)));
    return decideRunGate({
      repo: repo.fullName,
      environment: request.environment,
      codeownersFound: texts.some((t) => t !== null),
      defaultBranch: repo.defaultBranch,
      run,
      prs,
      codeowners,
      range,
    });
  } catch {
    return refuse("A read from the code host failed, so the run gets no secrets.");
  }
}
