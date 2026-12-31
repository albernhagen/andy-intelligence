import {
  PLAN_APPROVAL_ENVIRONMENT,
  PREVIEW_DEPLOY_ENVIRONMENT,
  type CodeHost,
  type CommitRange,
  type PullRequest,
  type RunApproval,
  type WorkflowRun,
} from "@andy/contracts";
import { globToRegExp } from "./gate-glob";

/**
 * AI-1113 (ADR-0596): the secrets check. A workflow job that names a gated environment waits until the
 * control plane answers; the answer decides whether the job may read that environment's secrets.
 * It approves only a run whose files nobody could have changed without Andy's merge in a way that
 * matters: a run on the default branch's own commits, or a run on an open, same-repo PR into the
 * default branch whose changes touch no file a gated job runs (`SECRETS_CHECK_PATHS`). In
 * `preview` only, a closed PR's close run passes on the same terms (AI-1299). In `plan`, a PR that
 * changes an `infra/` folder also needs Andy's approval of that run (AI-1451). Every other case, and every
 * failed or partial read, refuses.
 *
 * The changed files come from a compare of the default branch with the run's own commit, not from
 * the PR's file list: that list follows the PR's head, which can move while the gate reads it.
 */

/**
 * AI-1114 (ADR-0608): the files a gated job runs, or that steer the agent it starts. A PR that
 * changes one gets no secrets, and its review checks pass as "Andy reviews this PR himself"; any
 * other PR, owner-merge files included, keeps its agent reviews (Andy's pick, Dec 26). It covers
 * the workflows (any `.github/` folder, AI-1471, since builds may edit them all) and CODEOWNERS, Claude Code's project settings and MCP servers, the local actions
 * the review jobs use, and the review scripts with what they import. Every entry is a kept path
 * (merge-paths.ts), so a PR with no agent review always waits for Andy; a workflow edit that adds
 * no access merges without him once the reviews started from the default branch passed (AI-1434). `platform/actions/review-owner-check/scope.test.mjs`
 * fails when a review job starts running a file this list misses.
 */
export const SECRETS_CHECK_PATHS = [
  "**/.github/**",
  "**/CODEOWNERS",
  ".claude/settings*.json",
  ".mcp.json",
  "**/platform/actions/**",
  "scripts/review-*",
  "scripts/git-env.mjs",
];

/** The environment that holds the Terraform plan identity and the plan's variable secrets. */
const PLAN_ENVIRONMENT = "plan";

/**
 * AI-1451: whether any of these paths (old names of renames included) is in an `infra/` folder,
 * the Terraform a plan runs. At any depth (AI-1485): a project's plan may use `apps/x/infra/`.
 * Not in `SECRETS_CHECK_PATHS`: those also cost a PR its agent reviews.
 */
export const changesInfra = (paths: readonly string[]): boolean =>
  paths.some((p) => /(^|\/)infra\//i.test(p));

/**
 * The only environments the secrets check may approve: the executor's `agent` environment, the
 * review agents' `review` environment (AI-1114) and the preview check's `preview-check`
 * environment (AI-1311), which hold only the model credential, and this repo's
 * `plan` environment (AI-1280), which holds the read-only Terraform plan identity and the plan's
 * variable secrets. Every same-repo PR got those before; the rule only takes them away from a PR
 * that changes a workflow. AI-1299 (ADR-0636): `preview`, the environment PR previews deploy
 * from, created empty in managed repos. Any other environment that lists the App (production
 * deploy credentials, say) is refused, so it can't inherit this rule.
 */
export const GATED_ENVIRONMENTS = [
  "agent",
  "review",
  "preview-check",
  PLAN_ENVIRONMENT,
  PREVIEW_DEPLOY_ENVIRONMENT,
];

/**
 * AI-1299: the trigger of a PR's close run. GitHub's run data names only `pull_request`, not the
 * action, so a closed PR's run counts as its close run only when it was created after the PR
 * closed (a re-run keeps its creation time, so a run from before the close stays refused).
 */
export const CLOSED_PR_TRIGGER = "pull_request";

/** Triggers whose run on the default branch uses only that branch's own files. */
export const DEFAULT_BRANCH_TRIGGERS = ["push", "workflow_dispatch", "schedule"];

/** Most PRs one secrets check reads; the host lists the PRs whose head is the run's commit. */
export const MAX_GATED_PRS = 5;

/** AI-1433: the workflow on the default branch that runs a PR's reviews (`ReviewDispatches`). */
export const REVIEW_DISPATCH_WORKFLOW = "review-dispatch.yml";
/** The environment that holds the review agents' model token. */
const REVIEW_ENVIRONMENT = "review";

/**
 * AI-1433: whether a workflow run is the one started for a review record that is still open.
 * Throws when it can't be read.
 */
export type OpenReviewRun = (repo: string, runId: string) => Promise<boolean>;

export interface RunGateFacts {
  repo: string;
  environment: string;
  defaultBranch: string;
  run: WorkflowRun;
  /** The PRs the request names, each read again from the host. */
  prs: PullRequest[];
  /** Compare of the default branch with the run's commit (`default...headSha`); null when unread. */
  range: CommitRange | null;
  /** AI-1433: `OpenReviewRun`'s answer for this run; false when it wasn't asked. */
  openReview?: boolean;
  /** AI-1451: the reviewers' answers on this run; null or absent when unread or not needed. */
  approvals?: RunApproval[] | null;
}

export interface RunGateDecision {
  approved: boolean;
  /** One plain line for the run's page: only paths, numbers and our own words, no PR text. */
  reason: string;
}

const refuse = (reason: string): RunGateDecision => ({ approved: false, reason });

/** Changed paths (old names of renames included) that the secrets check protects. */
export function runGateProtected(paths: string[]): string[] {
  const res = SECRETS_CHECK_PATHS.map(globToRegExp);
  return [...new Set(paths.filter((p) => res.some((re) => re.test(p))))];
}

const isReviewDispatch = (run: WorkflowRun) =>
  run.path === `.github/workflows/${REVIEW_DISPATCH_WORKFLOW}`;

/**
 * AI-1433 (ADR-0715): anyone with Actions write, a PR's own run included, can start the review
 * workflow on the default branch. In `review`, a run of it passes only when this control plane's
 * App started it for a record that is still open. A run whose workflow isn't known is refused.
 */
function judgeReviewRun(facts: RunGateFacts): RunGateDecision | null {
  if (facts.environment !== REVIEW_ENVIRONMENT) return null;
  if (!facts.run.path) return refuse("The run's workflow file couldn't be read.");
  if (!isReviewDispatch(facts.run)) return null;
  if (!facts.run.startedByControlPlane)
    return refuse("The control plane didn't start this review run.");
  if (!facts.openReview) return refuse("The review run matches no open review.");
  return null;
}

function judgeDefaultBranchRun(facts: RunGateFacts): RunGateDecision {
  const { run, range } = facts;
  if (run.headBranch !== facts.defaultBranch)
    return refuse("The run is on a branch with no open PR from this repository.");
  if (!DEFAULT_BRANCH_TRIGGERS.includes(run.trigger))
    return refuse(`A ${run.trigger} run on the default branch isn't let through.`);
  if (!range || (range.status !== "identical" && range.status !== "behind"))
    return refuse("The run's commit isn't on the default branch.");
  const refused = judgeReviewRun(facts);
  if (refused) return refused;
  return { approved: true, reason: "The run uses the default branch's own files." };
}

/**
 * AI-1299: a closed PR's run passes only in `preview` (so the preview's cleanup runs), only for a
 * `pull_request` run created at or after the PR closed. Null: it may go on to the other checks.
 */
function judgeClosedPr(facts: RunGateFacts, pr: PullRequest): RunGateDecision | null {
  const { run } = facts;
  const closed = refuse(`PR #${pr.number} isn't open.`);
  if (facts.environment !== PREVIEW_DEPLOY_ENVIRONMENT) return closed;
  if (run.trigger !== CLOSED_PR_TRIGGER) return closed;
  const closedAt = Date.parse(pr.closedAt ?? "");
  const createdAt = Date.parse(run.createdAt ?? "");
  if (Number.isNaN(closedAt) || Number.isNaN(createdAt) || createdAt < closedAt) {
    return refuse(`PR #${pr.number} isn't open, and the run didn't start after it closed.`);
  }
  return null;
}

function judgePr(facts: RunGateFacts, pr: PullRequest): RunGateDecision | null {
  const { run } = facts;
  if (pr.fromFork) return refuse(`PR #${pr.number} comes from a fork.`);
  if (pr.state !== "open") {
    const refused = judgeClosedPr(facts, pr);
    if (refused) return refused;
  }
  if (!pr.intoDefaultBranch || pr.baseRef !== facts.defaultBranch)
    return refuse(`PR #${pr.number} doesn't target the default branch.`);
  if (pr.headSha !== run.headSha || pr.headRef !== run.headBranch)
    return refuse(`PR #${pr.number}'s head isn't the run's commit; a newer run will ask again.`);
  return null;
}

/** AI-1451: whether this answer depends on Andy's approval of the run. */
const needsPlanApproval = (facts: Pick<RunGateFacts, "environment" | "prs" | "range">): boolean =>
  facts.environment === PLAN_ENVIRONMENT &&
  facts.prs.length > 0 &&
  changesInfra(facts.range?.files?.items ?? []);

/**
 * AI-1451 (ADR-0720): a plan runs the PR's own providers and modules as an identity that reads the
 * state bucket. So a PR that changes `infra/` gets `plan` only when the repo's owner, a person,
 * approved this very run in `plan-approval`. Null: the PR needs no approval.
 */
function judgePlanApproval(facts: RunGateFacts, numbers: string): RunGateDecision | null {
  if (!needsPlanApproval(facts)) return null;
  if (!facts.approvals)
    return refuse(`PR ${numbers} changes infra/, and this run's approvals couldn't be read.`);
  const owner = facts.repo.split("/")[0]?.toLowerCase();
  const approved = facts.approvals.some(
    (a) =>
      a.state === "approved" &&
      a.byPerson &&
      a.by !== null &&
      a.by.toLowerCase() === owner &&
      a.environments.includes(PLAN_APPROVAL_ENVIRONMENT),
  );
  return approved
    ? { approved: true, reason: `The repository's owner approved this run's plan (PR ${numbers}).` }
    : refuse(
        `PR ${numbers} changes infra/, and the repository's owner hasn't approved this run in ${PLAN_APPROVAL_ENVIRONMENT}.`,
      );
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
  if (!range?.files) return refuse(`The files PR ${numbers} changes couldn't be read.`);
  if (!range.files.complete)
    return refuse(`PR ${numbers} changes more files than can be listed, so none is trusted.`);
  const hit = runGateProtected(range.files.items);
  if (hit.length > 0) {
    const more = hit.length > 5 ? ` and ${hit.length - 5} more` : "";
    return refuse(
      `PR ${numbers} changes files a job with secrets runs (${hit.slice(0, 5).join(", ")}${more}).`,
    );
  }
  return (
    judgePlanApproval(facts, numbers) ?? {
      approved: true,
      reason: `PR ${numbers} changes no file a job with secrets runs.`,
    }
  );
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
  /** AI-1433; absent: no review run started from the default branch passes. */
  openReviewRun?: OpenReviewRun,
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
    const range = await host.listCommitsBetween(repo.fullName, repo.defaultBranch, run.headSha);
    const openReview =
      isReviewDispatch(run) && openReviewRun !== undefined
        ? await openReviewRun(repo.fullName, run.id)
        : false;
    const { environment } = request;
    const approvals = needsPlanApproval({ environment, prs, range })
      ? await host.listRunApprovals(repo.fullName, run.id)
      : null;
    return decideRunGate({
      openReview,
      approvals,
      repo: repo.fullName,
      environment,
      defaultBranch: repo.defaultBranch,
      run,
      prs,
      range,
    });
  } catch {
    return refuse("A read from the code host failed, so the run gets no secrets.");
  }
}
