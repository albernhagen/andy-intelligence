import type { AgentTokenDelete, AgentTokenTarget, AgentTokenWrite } from "../entities/agent-token";
import type {
  AppAccess,
  BaselineProposal,
  PackagesProposal,
  ChangedFile,
  ChangedPatch,
  CheckAnnotation,
  CommitCheck,
  CommitRange,
  FileProposal,
  HeadCheck,
  Listing,
  OpenPullRequest,
  ProposedPullRequest,
  PullRequest,
  PullRequestCommit,
  PullRequestDetails,
  Repo,
  RepoSettingMethod,
  RepoSettingRead,
  RepoToken,
  RepoTree,
  RequiredCheck,
  RunApproval,
  WaitingWorkflowRun,
  WorkflowDispatch,
  WorkflowJob,
  WorkflowRun,
} from "../entities";
import type { DocsCommit } from "../entities/sections";
import type { DependencyAlertListing, ImageScanListing } from "./dependency-alerts";

/** AI-1484: the host refused a merge because `tool`'s code scanning alerts block it. */
export class ScanAlertsError extends Error {
  constructor(
    readonly tool: string,
    message: string,
  ) {
    super(message);
    this.name = "ScanAlertsError";
  }
}

/** Pages of 100 PR comments `reviewComment` and `putAppComment` read at most (ADR-0028). */
export const REVIEW_COMMENT_PAGES = 3;
/** The login review workflows comment as. */
export const REVIEW_BOT_LOGIN = "github-actions[bot]";
/**
 * AI-982 (ADR-0481): the label the control App puts on an agent PR when it filed the review's
 * leftover should-fix and question findings as follow-up tickets. The review workflow passes the
 * check on it only when the App added it; it is removed on the next push.
 */
export const REVIEW_DEFERRED_LABEL = "review-deferred";
/** The labels by which the repo's owner accepts one reviewer's findings on a commit. */
export const REVIEW_ACCEPTED_LABELS = {
  security: "security-accepted",
  adversarial: "review-accepted",
} as const;
/** AI-1519: the labels that pass a review's check on one commit, so a push removes them. */
export const REVIEW_OVERRIDE_LABELS = [
  REVIEW_ACCEPTED_LABELS.security,
  REVIEW_ACCEPTED_LABELS.adversarial,
  REVIEW_DEFERRED_LABEL,
] as const;
export type ReviewOverrideLabel = (typeof REVIEW_OVERRIDE_LABELS)[number];
/** AI-982: starts the control App's PR comment naming the follow-up tickets. */
export const REVIEW_DEFERRED_MARKER = "<!-- review-deferred -->";

/** At most this many commits per `listCommitsBetween` (ADR-0028); a release past it is cut. */
export const RANGE_COMMITS_MAX = 100;

// ── CodeHost ─────────────────────────────────────────────────────────────────
// The code host through our App (ARCHITECTURE §6). v1.x: GitHub App. Grows with the slices
// that need it (workflow dispatch: M1.6a; PR/check reads for the watchdog: M1.6b).

/** What `CodeHost.updateBranch` did (AI-388). */
export type UpdateBranchResult = "updated" | "conflict" | "head_moved";

/** What `CodeHost.reopenPullRequest` did (AI-1413). */
export type ReopenOutcome = "reopened" | "open" | "merged" | "branch_missing" | "missing";

/** What `createReleaseTag` did, and the commit the tag points at. */
export type ReleaseTagResult =
  { result: "created"; sha: string } | { result: "exists"; sha: string | null };

export interface CodeHost {
  /** The repo, or null when it doesn't exist or our App isn't installed on it. */
  getRepo(fullName: string): Promise<Repo | null>;
  /** Repos the App is installed on (at most 100), sorted by name. */
  listInstalledRepos(): Promise<Repo[]>;
  /**
   * A token for one repo with contents + pull requests write, valid about an hour; null when
   * the App isn't installed there. Callers decide who may get one (ADR-0043). `workflows`
   * (AI-1281) adds workflows write, for a build whose change touches a workflow file; the caller
   * first checks `appAccess` that the installation accepted it.
   */
  issueRepoToken(fullName: string, options?: { workflows?: boolean }): Promise<RepoToken | null>;
  /**
   * Starts `workflow` (a file name in the repo's workflow directory) on the default branch with
   * string inputs. Null when the App isn't installed on the repo.
   */
  dispatchWorkflow(
    fullName: string,
    workflow: string,
    inputs: Record<string, string>,
  ): Promise<WorkflowDispatch | null>;
  /** Null when the run or the repo isn't known. */
  getWorkflowRun(fullName: string, runId: string): Promise<WorkflowRun | null>;
  /**
   * AI-1516: whether `workflow` (a file name in the repo's workflow directory) has any run for the
   * commit `sha`, in any state: a cancelled one counts, one that concluded `skipped` (every job
   * skipped, so nothing ran) doesn't. Null when the workflow, the repo or the install isn't known; a
   * failed read throws.
   */
  hasWorkflowRun(fullName: string, workflow: string, sha: string): Promise<boolean | null>;
  /**
   * AI-1495: the run's latest jobs (one page, at most 100). Empty while the run itself waits for
   * another run. Null when the run or the repo isn't known; a failed read throws.
   */
  listRunJobs(fullName: string, runId: string): Promise<WorkflowJob[] | null>;
  /**
   * The end of a workflow run's log, at most `maxChars` characters (AI-647: a failed agent task's
   * log for its chat): its first failed job's log, else its last job's. With `job`, that job's log
   * and no other (AI-1468), also when a calling workflow runs it. Null only when the run, the
   * repo, the job or a log isn't there; a failed read (an outage, the limit) throws. Untrusted
   * text: the task's own tools wrote it.
   */
  workflowRunLog(
    fullName: string,
    runId: string,
    maxChars: number,
    job?: string,
  ): Promise<string | null>;
  /**
   * AI-1113 (ADR-0596): answers a run waiting on the secrets check for `environment`: approved lets
   * its job read that environment's secrets, refused fails the job. `comment` shows on the run.
   * False when the run, the repo or the install isn't known, or the run was already answered.
   */
  answerRunGate(
    fullName: string,
    runId: string,
    environment: string,
    approved: boolean,
    comment: string,
  ): Promise<boolean>;
  /**
   * AI-1276: at most `max` (1 to 100) of the repo's runs waiting on a deployment check, newest
   * first. Null when the repo or the install isn't known.
   */
  listWaitingRuns(fullName: string, max: number): Promise<WaitingWorkflowRun[] | null>;
  /**
   * AI-1276: the environments a run is waiting on a deployment check for (any check, not only
   * ours). Null when the run, the repo or the install isn't known.
   */
  listRunGateEnvironments(fullName: string, runId: string): Promise<string[] | null>;
  /**
   * AI-1451: every answer reviewers gave to the run's environments, in the host's order. Null when
   * the run, the repo or the install isn't known; empty when nobody answered.
   */
  listRunApprovals(fullName: string, runId: string): Promise<RunApproval[] | null>;
  /** Asks the code host to stop the run; a finished or unknown run is a no-op. */
  cancelWorkflowRun(fullName: string, runId: string): Promise<void>;
  /** Null when the pull request or the repo isn't known. */
  getPullRequest(fullName: string, number: number): Promise<PullRequest | null>;
  /** The PR's description and who merged it when (AI-159); null when the PR or repo isn't known. */
  getPullRequestDetails(fullName: string, number: number): Promise<PullRequestDetails | null>;
  /**
   * Rewrites a PR's description (AI-665: the summary card): reads the whole description, passes it
   * to `edit`, and writes what `edit` returns only when it differs. `missing` when the repo or PR
   * isn't known or the App isn't installed; `skipped` when `edit` returned null or the description
   * couldn't be read whole. Untrusted text either way: `edit` must treat it as data.
   */
  editPullRequestBody(
    fullName: string,
    number: number,
    edit: (body: string) => string | null,
  ): Promise<"written" | "unchanged" | "missing" | "skipped">;
  /**
   * AI-881: turns an open PR into a draft (`draft: true`) or marks it ready for review. `missing`
   * when the repo or PR isn't known, the App isn't installed, or the PR isn't open; `unchanged`
   * when it already is so. Optional: hosts without it leave PRs as they are.
   */
  setPullRequestDraft?(
    fullName: string,
    number: number,
    draft: boolean,
  ): Promise<"written" | "unchanged" | "missing">;
  /**
   * AI-1310: sets the title of an open PR the App opened (the `release-note` check wants its
   * ticket key first). False when the repo or PR isn't known, the PR isn't open, or the App didn't
   * open it. Optional: hosts without it leave titles as they are.
   */
  retitlePullRequest?(fullName: string, number: number, title: string): Promise<boolean>;
  /** Empty and complete when the repo isn't known. */
  listChangedFiles(fullName: string, number: number): Promise<Listing<ChangedFile>>;
  /**
   * The PR's changed files with their patches (AI-991), from as many pages as `listChangedFiles`
   * reads. Empty and complete when the repo isn't known. Untrusted text.
   */
  listChangedPatches(fullName: string, number: number): Promise<Listing<ChangedPatch>>;
  /**
   * Whether merging the PR into the default branch now would change no file (AI-991: its change
   * is already there): the host's trial merge of head `expectedHeadSha` onto the default branch's
   * current tip has that tip's own content. Null when that can't be shown: no trial merge yet or
   * a stale one, a conflict, a moved head, a PR not into the default branch, an unknown repo or PR.
   */
  mergeChangesNothing(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<boolean | null>;
  /**
   * The latest result per check on a commit. With `names`, only checks of those names are read
   * (AI-530): a busy commit carries hundreds of runs, but a verdict needs only its required ones.
   */
  listHeadChecks(
    fullName: string,
    sha: string,
    names?: readonly string[],
  ): Promise<Listing<HeadCheck>>;
  /**
   * The end of a completed check run's log, at most `maxChars` characters (AI-443): the job's log
   * when the host keeps one, else the check's own summary; null when there is neither. Untrusted
   * text: a PR's code wrote it.
   */
  checkLog(fullName: string, checkId: number, maxChars: number): Promise<string | null>;
  /**
   * Asks the code host to run a completed check again on the same commit (AI-595: the merge
   * queue re-runs a red default branch's failed check once). True when a re-run started; false
   * when the host refused it (another app's check, its run still busy, unknown repo or check).
   */
  rerunCheck(fullName: string, checkId: number): Promise<boolean>;
  /**
   * Posts a check on commit `sha` with the App's identity (AI-885: the `task-evals` check); a
   * later post of the same name replaces it on the host's view. Throws for a check that fails
   * `CommitCheck` or a sha that isn't a full commit id. False when the repo isn't known or the App
   * isn't installed.
   */
  postCheck(fullName: string, sha: string, check: CommitCheck): Promise<boolean>;
  /**
   * The newest comment on a pull request that a review workflow (`github-actions[bot]`) wrote and
   * that starts with `marker` (AI-831: the review's findings for a fix run), its last `maxChars`
   * characters; null when there is none, or the repo or PR isn't known. Reads at most
   * `REVIEW_COMMENT_PAGES` pages of comments. Untrusted text: the review read the PR's code.
   */
  reviewComment(
    fullName: string,
    number: number,
    marker: string,
    maxChars: number,
  ): Promise<string | null>;
  /**
   * AI-1518 (ADR-0762): writes the App's own comment that starts with `marker` on a pull request:
   * replaces it when the App already has one in the first `REVIEW_COMMENT_PAGES` pages, else posts
   * it. Never touches anyone else's comment. `body` starts with `marker`. False when the repo or
   * PR isn't known or the App isn't installed; throws on any other host error.
   */
  putAppComment(fullName: string, number: number, marker: string, body: string): Promise<boolean>;
  /**
   * AI-982 (ADR-0481): posts `comment` on the pull request, then puts the `REVIEW_DEFERRED_LABEL`
   * on it, which re-runs its adversarial review check to pass on the findings the comment defers.
   * Only that label: this port can't add Andy's override labels. False when the repo or PR isn't
   * known or the App isn't installed. Throws on any other host error.
   */
  markReviewDeferred(fullName: string, number: number, comment: string): Promise<boolean>;
  /**
   * AI-1519: takes these labels off the pull request; one that isn't on it is fine. Only the
   * `REVIEW_OVERRIDE_LABELS`, and this port can't add the owner's two. False when the repo isn't
   * known or the App isn't installed. Throws on any other host error.
   */
  removeReviewLabels(
    fullName: string,
    number: number,
    labels: readonly ReviewOverrideLabel[],
  ): Promise<boolean>;
  /**
   * The first notes (at most 50) a check left on its run (AI-548: the merge card reads CI's
   * changed-line coverage from one); null when the repo or check isn't known.
   */
  checkAnnotations(fullName: string, checkId: number): Promise<CheckAnnotation[] | null>;
  /** The checks `branch` requires before a merge; empty when none are configured. */
  listRequiredChecks(fullName: string, branch: string): Promise<RequiredCheck[]>;
  listPullRequestCommits(fullName: string, number: number): Promise<Listing<PullRequestCommit>>;
  /** The file's text at `ref`; null when there is no such file. */
  readFile(fullName: string, path: string, ref: string): Promise<string | null>;
  /**
   * Names of the files directly in `dir` at `ref` (no subfolders), sorted; null when the repo or
   * the folder doesn't exist (AI-142).
   */
  listFiles(fullName: string, dir: string, ref: string): Promise<string[] | null>;
  /**
   * Every file at `ref`, in every folder, sorted by path (AI-436: the refine chat's file list),
   * with its mode and content id (AI-1432: the platform files release check); `truncated` when the
   * host cut the list. Null when the repo or the ref doesn't exist.
   */
  listTree(fullName: string, ref: string): Promise<RepoTree | null>;
  /**
   * Squash-merges with the App's identity, only if the head is still `expectedHeadSha`. Throws
   * when the host refuses (conflict, branch rules, a moved head): `ScanAlertsError` when code
   * scanning alerts block it (AI-1484). Resolves to the squash commit's sha, or null when the
   * host didn't report one.
   */
  mergePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<string | null>;
  /**
   * Whether commit `head` already contains `base` (a branch or commit): true when `head` is
   * ahead of it or the same. Null when the repo or a ref isn't known.
   */
  headContains(fullName: string, head: string, base: string): Promise<boolean | null>;
  /**
   * Merges the default branch into the PR's branch with the App's identity (a merge commit, never
   * a rebase), only if its head is still `expectedHeadSha` (AI-388: the merge queue's own sync).
   * `conflict`: the merge isn't clean; `head_moved`: the head changed first. Throws for any other
   * refusal, or when the App isn't installed.
   */
  updateBranch(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<UpdateBranchResult>;
  /**
   * A fingerprint of the PR's own changes against its base (AI-388): each changed path, its old
   * path and its patch, with hunk line numbers left out, so merging an unrelated default branch in
   * keeps it. Null when the host can't show every patch (too many files, a binary or huge file):
   * callers treat that as changed.
   */
  diffDigest(fullName: string, number: number): Promise<string | null>;
  /**
   * The commits `head` has that `base` lacks, oldest first, at most `RANGE_COMMITS_MAX`
   * (`complete` false past it), and how the two relate (AI-169: M6.8). Null when the repo, the
   * App's install or a commit isn't known.
   */
  listCommitsBetween(fullName: string, base: string, head: string): Promise<CommitRange | null>;
  /**
   * Commits one file on a new branch cut from the default branch, with the App's identity, and
   * opens a pull request into the default branch (AI-107). Null when the App isn't installed.
   * Throws when the branch already exists or the host refuses.
   */
  proposeFile(fullName: string, proposal: FileProposal): Promise<ProposedPullRequest | null>;
  /**
   * Opens a pull request that reverts merged pull request `number` into the default branch, with
   * the App's identity and the given title and body (AI-947: a change whose record read `worse`).
   * The App's own branch and commit, opened as a draft so nothing merges it on its own. Null when the App isn't installed or the
   * PR isn't known. Throws when the host refuses (not merged, a revert that doesn't apply).
   */
  revertPullRequest(
    fullName: string,
    number: number,
    text: { title: string; body: string },
  ): Promise<ProposedPullRequest | null>;
  /**
   * Open pull requests into the default branch whose head branch is in the same repo and starts
   * with `headPrefix` (AI-484: an open brief PR), newest first, read from at most the 500 newest
   * open PRs. Null when the App isn't installed.
   */
  listOpenPullRequests(fullName: string, headPrefix: string): Promise<ProposedPullRequest[] | null>;
  /**
   * Commits files on an existing docs PR branch (AI-740: a later section edit joins the open
   * docs PR), each its own commit, with the App's identity; a null `content` deletes the file.
   * False when the App isn't installed. Throws when the branch is missing or the host refuses.
   */
  commitDocs(fullName: string, commit: DocsCommit): Promise<boolean>;
  /**
   * Open pull requests into the default branch, any head, newest first (AI-730), from at most the
   * 100 newest open PRs (`complete` false when there are more). Null when the App isn't installed.
   */
  listOpenPullRequestSummaries(fullName: string): Promise<Listing<OpenPullRequest> | null>;
  /**
   * The head commit of a pull request that holds no one's work but the App's, the one rule for
   * every `closeProposal` (AI-1571): each commit is the App's own, or a merge that only brings in
   * the default branch, whoever made it, and whose content is exactly the clean merge. Null when
   * any other commit is on it, when the host can't tell, or when the PR or repo isn't known.
   */
  appOnlyHead(fullName: string, number: number): Promise<string | null>;
  /**
   * Comments `comment` on an open pull request the App proposed, closes it, then deletes its head
   * branch (AI-633: a newer baseline update replaces a stale one). Refused (false), with nothing
   * written, unless the PR is open, its head is a branch in this repo still at `expectedHeadSha`,
   * and that is its `appOnlyHead`. False too when the repo isn't known. Deleting the branch is
   * best effort.
   */
  closeProposal(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ): Promise<boolean>;
  /**
   * Commits the project baseline's files in one commit on a new `baseline/<x>` branch cut from
   * the default branch, with the App's identity, and opens a pull request into the default
   * branch (AI-113). Null when the App isn't installed. Throws when the repo is empty, the branch
   * already exists or the host refuses; a branch this call created is deleted again.
   */
  /**
   * Closes an open pull request, then comments `comment` on it, best effort (AI-991: an unowned PR
   * whose change is on the default branch or that a newer one replaces). A failed close throws
   * before any comment, so a retry never repeats it. Its head branch is never deleted.
   * Refused (false), with nothing written, unless the PR is open, its head is a branch in this
   * repo and still at `expectedHeadSha`. False too when the repo isn't known.
   */
  closePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ): Promise<boolean>;
  /**
   * Reopens a closed pull request (AI-1413: Undo of Autopilot's close), then comments `comment`
   * on it, best effort. Answers what happened: `reopened`; `open` (already open, nothing
   * written); `merged` (a merged PR can't reopen); `branch_missing` (its head branch is gone, or
   * the host refused the reopen); `missing` (no such repo, PR or App install).
   */
  reopenPullRequest(fullName: string, number: number, comment: string): Promise<ReopenOutcome>;
  proposeFiles(fullName: string, proposal: BaselineProposal): Promise<ProposedPullRequest | null>;
  /**
   * Commits a packages PR's files (AI-1435) in one commit on `proposal.baseSha`, with the App's
   * identity, on a new `packages/<x>` branch, and opens it into the default branch. Its parent is
   * the commit the files were resolved on, so a newer default branch is merged or conflicts, never
   * overwritten. Null when the App isn't installed. Throws when `baseSha` isn't on the default
   * branch, the branch already exists or the host refuses.
   */
  proposePackages(
    fullName: string,
    proposal: PackagesProposal,
  ): Promise<ProposedPullRequest | null>;
  /**
   * What the App's installation on the repo has accepted (AI-563): whether it may write workflow
   * files, and where the owner accepts new permissions. Null when the App isn't installed.
   */
  appAccess(fullName: string): Promise<AppAccess | null>;
  /**
   * One read of a repo setting for the baseline report (AI-113): `subpath` is the code host's API
   * path under the repo (e.g. `rulesets`, `labels/x`; "" is the repo itself), read with the
   * App's identity. Answers the host's status, so a refused read (401/403: the App has no
   * administration permission) is told apart from a missing one (404). Null when the App isn't
   * installed. Read-only; throws for a subpath with `..`, a leading `/` or other unsafe text.
   */
  readRepoSetting(fullName: string, subpath: string): Promise<RepoSettingRead | null>;
  /**
   * One write of a repo setting with the App's identity (AI-429, ADR-0173: the baseline settings
   * rollout). Only the writes `assertSettingWrite` allows; throws for anything else. Answers the
   * host's status (403: the App has no administration permission). Null when the App isn't
   * installed.
   */
  writeRepoSetting(
    fullName: string,
    method: RepoSettingMethod,
    subpath: string,
    body?: unknown,
  ): Promise<RepoSettingRead | null>;
  /**
   * Writes the agent token (AI-565, ADR-0212) as secret `CLAUDE_CODE_OAUTH_TOKEN` on the repo
   * (`repo`) or on one of its token environments (`agent`, `review`, `preview-check`), sealed with the host's public key
   * for that target, with the App's identity. The secret name and environment are fixed: no
   * other secret can be written. The value is never logged or returned. Answers `refused` with
   * the host's status (403: the App lacks Secrets or Environments write), `no_environment` when
   * the repo has no such environment. Null when the App isn't installed.
   */
  writeAgentToken(
    fullName: string,
    target: AgentTokenTarget,
    value: string,
  ): Promise<AgentTokenWrite | null>;
  /**
   * AI-1274 (ADR-0611): deletes the repo-level `CLAUDE_CODE_OAUTH_TOKEN` secret, the one fixed
   * name, once the token environments hold it. Never any other secret, never an environment's.
   * `absent` on 404; `refused` with the host's status on another 4xx. Null when the App isn't
   * installed.
   */
  deleteAgentToken(fullName: string): Promise<AgentTokenDelete | null>;
  /**
   * The repo's open high and critical dependency security alerts (AI-498): one page of at most
   * 100, read with the App's identity. `no_permission` when the App
   * lacks the alerts read grant; `alerts_off` when the repo has alerts turned off. Null when the
   * repo or the App's install isn't known.
   */
  listDependencyAlerts(fullName: string): Promise<DependencyAlertListing | null>;
  /**
   * The default branch's last container image scan findings (AI-618): the newest unexpired
   * `image-scan-packages` artifact from a default-branch run, read with the App's identity
   * (Actions read). Null when the repo or the App's install isn't known.
   */
  listImageScanFindings(fullName: string): Promise<ImageScanListing | null>;
  /** The branch's tip commit; null when the branch, the repo or the App's install is missing. */
  branchSha(fullName: string, branch: string): Promise<string | null>;
  /**
   * Creates the release tag `tag` (`vMAJOR.MINOR.PATCH`) at `sha` with the App's identity
   * (AI-416, ADR-0168: the baseline CLI's tag on merge). `exists` when that tag is already there
   * (tags never move), with the commit it points at (null when the host can't say). Throws for
   * any other name or sha, or when the App isn't installed.
   */
  createReleaseTag(fullName: string, tag: string, sha: string): Promise<ReleaseTagResult>;
}
