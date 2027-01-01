import { z } from "zod";
import { Id, Timestamp } from "./common";

// ── Code host (ARCHITECTURE §6 `CodeHost`) ─────────────────────────────────────
// Repos, pull requests, checks and workflow runs as the domain sees them. Adapters map the
// vendor's webhook payloads onto these; raw payloads are never stored.

/** "owner/name", the code host's full repo name. Compare case-insensitively. */
export const RepoName = z.string().regex(/^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100}$/);
export type RepoName = z.infer<typeof RepoName>;

export const Repo = z.object({
  /** Canonical spelling from the code host. */
  fullName: RepoName,
  defaultBranch: z.string().min(1),
  private: z.boolean(),
  url: z.url(),
});
export type Repo = z.infer<typeof Repo>;

export const PullRequestState = z.enum(["open", "closed", "merged"]);
export type PullRequestState = z.infer<typeof PullRequestState>;

export const PullRequest = z.object({
  number: z.number().int().positive(),
  state: PullRequestState,
  draft: z.boolean(),
  /** Untrusted text; capped by the adapter. */
  title: z.string().max(256),
  /**
   * Untrusted text: the description's first line only (it may carry a ticket key), capped. Leading
   * HTML comments and a "_Requested by …_" line are skipped (`descriptionFirstLine`, AI-450).
   */
  bodyFirstLine: z.string().max(256).default(""),
  /** Opened from another repo (anyone can do that on a public repo); never moves a ticket. */
  fromFork: z.boolean().default(false),
  /** Targets the repo's default branch; only such a merge completes a ticket (ADR-0056). */
  intoDefaultBranch: z.boolean().default(false),
  headRef: z.string().min(1),
  headSha: z.string().min(1),
  baseRef: z.string().min(1),
  /** The base branch's commit the PR was last compared with (AI-944: an eval case's base); absent when unknown. */
  baseSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
  url: z.url(),
  /** The commit a merge made on the base branch (AI-188); absent or null when not merged or unknown. */
  mergeSha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullable()
    .optional(),
  /** Label names (AI-215, capped); absent when not read, which the merge verdict treats as unknown. */
  labels: z.array(z.string().max(100)).max(100).nullable().optional(),
  /** Files and lines the PR changes (AI-548: the merge card); absent or null when not read. */
  size: z
    .object({
      files: z.number().int().nonnegative(),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    })
    .nullable()
    .optional(),
  /**
   * AI-607 (ADR-0222): GitHub reports a merge conflict with the base branch (`mergeable_state`
   * `dirty`). False: no conflict; absent or null: not read, or GitHub hasn't computed it yet.
   */
  conflicts: z.boolean().nullable().optional(),
  /**
   * AI-1299: when the PR was last closed or merged; absent or null when open or not read. The
   * secrets check lets a closed PR's `preview` run through only when the run started after it.
   */
  closedAt: Timestamp.nullable().optional(),
});
export type PullRequest = z.infer<typeof PullRequest>;
/**
 * Who opened a PR (AI-730): this control plane's App, another bot (Dependabot), or a person (a
 * Claude session pushes as one).
 */
export const PullRequestAuthorKind = z.enum(["app", "bot", "user"]);
export type PullRequestAuthorKind = z.infer<typeof PullRequestAuthorKind>;

/**
 * One open PR into the default branch from the list endpoint (AI-730), for finding PRs no ticket
 * owns. Its title is never read: everything here but `bodyFirstLine` is the host's own data, and
 * `bodyFirstLine` only ever selects a ticket key.
 */
export const OpenPullRequest = z.object({
  number: z.number().int().positive(),
  url: z.url(),
  draft: z.boolean(),
  /** Opened from another repo (anyone can on a public repo): never acted on. */
  fromFork: z.boolean(),
  headRef: z.string().min(1),
  headSha: z.string().min(1),
  /** Untrusted: the description's first line (`descriptionFirstLine`), for a ticket key only. */
  bodyFirstLine: z.string().max(256),
  /** Untrusted: the PR's title, capped (AI-1310: an App PR's title gets its ticket key). */
  title: z.string().max(256).default(""),
  /** The author's login as the host gives it, e.g. `dependabot[bot]`. */
  author: z.string().min(1).max(100),
  authorKind: PullRequestAuthorKind,
  createdAt: Timestamp,
});
export type OpenPullRequest = z.infer<typeof OpenPullRequest>;

export const ProposedPullRequest = z.object({
  number: z.number().int().positive(),
  url: z.url(),
  branch: z.string().min(1),
});
export type ProposedPullRequest = z.infer<typeof ProposedPullRequest>;

export const CheckStatus = z.enum(["queued", "in_progress", "completed"]);
export type CheckStatus = z.infer<typeof CheckStatus>;

export const CheckConclusion = z.enum([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
  "other",
]);
export type CheckConclusion = z.infer<typeof CheckConclusion>;

export const CheckRun = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(256),
  status: CheckStatus,
  conclusion: CheckConclusion.nullable(),
  headSha: z.string().min(1),
  url: z.url(),
  pullRequestNumbers: z.array(z.number().int().positive()),
  /**
   * The branch the checked commit was pushed to (AI-574), so handlers can skip PRs that aren't a
   * build agent's without reading the code host. Null or absent when the host didn't say.
   */
  headBranch: z.string().max(256).nullable().optional(),
});
export type CheckRun = z.infer<typeof CheckRun>;

/** One path a pull request changes; `previousPath` is set for a rename. Untrusted names. */
export const ChangedFile = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).nullable(),
  /** Lines the file adds and removes (AI-825: the PR card's net code lines); absent when not read. */
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
});
export type ChangedFile = z.infer<typeof ChangedFile>;

/** A changed file's longest patch the host returns (AI-991); a longer one reads as null. */
export const CHANGED_PATCH_MAX = 64_000;

/**
 * One path a pull request changes, with its patch (AI-991: an unowned PR a newer one replaces).
 * `patch` is null when the host leaves it out (binary, huge) or it is over `CHANGED_PATCH_MAX`.
 * Untrusted text: whoever opened the PR wrote it.
 */
export const ChangedPatch = z.object({
  path: z.string().min(1),
  previousPath: z.string().min(1).nullable(),
  patch: z.string().max(CHANGED_PATCH_MAX).nullable(),
});
export type ChangedPatch = z.infer<typeof ChangedPatch>;

/** How severe a code scanning alert is: the first four are security alerts, the rest are not. */
export const AlertSeverity = z.enum([
  "critical",
  "high",
  "medium",
  "low",
  "error",
  "warning",
  "note",
]);
export type AlertSeverity = z.infer<typeof AlertSeverity>;

/**
 * The new alerts a code scanning tool's check reports on a commit (AI-1484). `severities` are the
 * ones the host names, which may not cover every alert. A check can pass and still report some.
 */
export const NewAlerts = z.object({
  total: z.number().int().positive(),
  severities: z.array(AlertSeverity).max(AlertSeverity.options.length),
});
export type NewAlerts = z.infer<typeof NewAlerts>;

/**
 * AI-1520: why the control plane's own review check says what it says, when that can change with no
 * new commit. `draft`: passing because the PR is a draft. `capped`: a limit stopped the review.
 * `retrying`: the review didn't start and is tried again. `accepted`: passing only by the owner's
 * label, which can be on another PR with the same commit.
 */
export const ReviewCheckReason = z.enum(["draft", "capped", "retrying", "accepted"]);
export type ReviewCheckReason = z.infer<typeof ReviewCheckReason>;

/** The latest result of one named check on a commit. `sourceId`: the app that reported it. */
export const HeadCheck = z.object({
  name: z.string().min(1).max(256),
  status: CheckStatus,
  conclusion: CheckConclusion.nullable(),
  sourceId: z.string().nullable(),
  /** The host's id of this check run, for reading its log (AI-443); null or absent when unknown. */
  id: z.number().int().positive().nullable().optional(),
  /** The check's page on the code host (AI-548); null or absent when unknown. */
  url: z.url().nullable().optional(),
  /** When it finished (AI-730: how long a bot's PR has been red); null or absent when not done or unknown. */
  completedAt: Timestamp.nullable().optional(),
  /** AI-1484: new code scanning alerts it reports, whatever its conclusion; absent when none. */
  newAlerts: NewAlerts.optional(),
  /** AI-1520: as posted. Any app can write one, so it counts only with the expected `sourceId`. */
  reason: ReviewCheckReason.optional(),
});
export type HeadCheck = z.infer<typeof HeadCheck>;

/** The task evals' check name (AI-885). */
export const TASK_EVALS_CHECK = "task-evals";

/**
 * AI-1433: the checks of the PR reviews started from the default branch, one per reviewer, in a repo
 * whose branch rules take the required review checks from elsewhere. Not required.
 */
export const REVIEW_MAIN_CHECKS = {
  security: "security-review-main",
  adversarial: "adversarial-review-main",
} as const;

/**
 * AI-1520 (ADR-0784): the required review checks, one per reviewer. The control plane posts under
 * these names only where the branch rules name its own App as the source of both.
 */
export const REVIEW_REQUIRED_CHECKS = {
  security: "security-review",
  adversarial: "adversarial-review",
} as const;

/** Every check name the control plane may post. */
const POSTED_CHECKS = [
  TASK_EVALS_CHECK,
  REVIEW_MAIN_CHECKS.security,
  REVIEW_MAIN_CHECKS.adversarial,
  REVIEW_REQUIRED_CHECKS.security,
  REVIEW_REQUIRED_CHECKS.adversarial,
] as const;
const REQUIRED_NAMES: readonly string[] = Object.values(REVIEW_REQUIRED_CHECKS);

/**
 * A check the control plane posts on a commit (`POSTED_CHECKS`). In progress with
 * no conclusion, or completed with `success` or `failure`. Each post adds a new run of that name;
 * the code host shows the newest.
 */
export const CommitCheck = z
  .object({
    /**
     * Only the control plane's own names: the App may write checks on every installed repo, so a
     * check under another name (a required CI check's, say) could pass a merge gate it doesn't own.
     */
    name: z.enum(POSTED_CHECKS),
    status: z.enum(["in_progress", "completed"]),
    /** AI-945: `neutral` for a run skipped on a person's PR: it passes a required check. */
    conclusion: z.enum(["success", "neutral", "failure"]).nullable(),
    title: z.string().min(1).max(200),
    /** The code host takes 65,535 characters. */
    summary: z.string().max(60_000),
    /** The control plane's page for it; https only. */
    detailsUrl: z.url().startsWith("https://").nullable(),
    /** AI-1520: kept on the check, so it can be read back when the control plane's record is gone. */
    reason: ReviewCheckReason.optional(),
  })
  .refine((c) => (c.status === "completed") === (c.conclusion !== null), {
    message: "a completed check has a conclusion; one in progress has none",
  })
  .refine((c) => c.conclusion !== "neutral" || !REQUIRED_NAMES.includes(c.name), {
    message: "a required review check is never neutral: the code host counts that as a pass",
  });
export type CommitCheck = z.infer<typeof CommitCheck>;

/**
 * One note a check left on its run (AI-548: CI's changed-line coverage; AI-1484: a code scanning
 * alert, with the `path` and `line` it names). Untrusted, capped.
 */
export const CheckAnnotation = z.object({
  title: z.string().max(256),
  message: z.string().max(1000),
  path: z.string().max(500).optional(),
  line: z.number().int().positive().optional(),
});
export type CheckAnnotation = z.infer<typeof CheckAnnotation>;

/**
 * The alerts a branch's code scanning rule blocks a merge on (AI-1484): `security` for security
 * alerts, `other` for the rest.
 */
export const AlertThresholds = z.object({
  security: z.enum(["none", "critical", "high_or_higher", "medium_or_higher", "all"]),
  other: z.enum(["none", "errors", "errors_and_warnings", "all"]),
});
export type AlertThresholds = z.infer<typeof AlertThresholds>;

/**
 * A check a branch requires; `sourceId` null means any reporter counts. `codeScanning` marks a
 * code scanning tool the branch rules name (AI-1124): its check run, named after the tool, holds
 * a PR only once it is on the head; a repo that never uploads that tool's results isn't stalled.
 * `blocksOn`: that rule's thresholds; absent when unknown.
 */
export const RequiredCheck = z.object({
  name: z.string().min(1).max(256),
  sourceId: z.string().nullable(),
  codeScanning: z.boolean().optional(),
  blocksOn: AlertThresholds.optional(),
});
export type RequiredCheck = z.infer<typeof RequiredCheck>;

/**
 * A commit on a pull request; `author` is the host login, else the git author name. `verified`
 * (AI-978): the code host checked the commit's signature and linked its author to an account, so
 * `author` is not a free-text name anyone can write; absent means no.
 */
export const PullRequestCommit = z.object({
  sha: z.string().min(1),
  author: z.string().nullable(),
  verified: z.boolean().optional(),
  /** AI-1520: the committer's account, which the signature is checked against; absent: unknown. */
  committer: z.string().optional(),
});
export type PullRequestCommit = z.infer<typeof PullRequestCommit>;

/** How `head` relates to `base`: what a compare of `base...head` reports (AI-169: M6.8). */
export const CommitRangeStatus = z.enum(["ahead", "identical", "behind", "diverged"]);
export type CommitRangeStatus = z.infer<typeof CommitRangeStatus>;

/** A commit in a range; `title` is its message's first line, cut to 256 characters. */
export const RangeCommit = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  title: z.string().max(256),
});
export type RangeCommit = z.infer<typeof RangeCommit>;

/**
 * The commits `head` has that `base` lacks, oldest first, capped (ADR-0028).
 * @public Used by @andy/domain, @andy/github through `exports.gen.ts`, which knip doesn't follow.
 */
export interface CommitRange {
  status: CommitRangeStatus;
  commits: Listing<RangeCommit>;
  /**
   * AI-1163: the paths the range changed (and old paths of renames), when the host lists them;
   * `complete` false past its cap. Absent: unknown, so a caller must treat any path as changed.
   */
  files?: Listing<string>;
}

/** A capped listing. `complete` false means more exist, so a caller must not assume none match. */
export interface Listing<T> {
  items: T[];
  complete: boolean;
}

/** One file in a repo's tree (AI-1432): its git mode and the id git gives its content. */
export interface TreeFile {
  path: string;
  /** `100644` for a plain file; `100755` executable, `120000` symbolic link. */
  mode: string;
  /** Git's SHA-1 of the content (its blob id): equal ids mean equal bytes. */
  sha: string;
}

/**
 * Every file at one commit, sorted by path; `truncated` when the host cut the list.
 * @public Used by @andy/domain, @andy/github through `exports.gen.ts`, which knip doesn't follow.
 */
export interface RepoTree {
  paths: string[];
  /** The same files as `paths`, with mode and content id. Submodules are in neither. */
  files: TreeFile[];
  truncated: boolean;
}

/** A CI workflow run (GitHub Actions in v1.x); M1.6 correlates these with Runs. */
export const WorkflowRun = z.object({
  id: z.string().min(1),
  name: z.string().max(256),
  /** What started it, e.g. "pull_request", "workflow_dispatch". */
  trigger: z.string().min(1),
  status: CheckStatus,
  conclusion: CheckConclusion.nullable(),
  headBranch: z.string().nullable(),
  headSha: z.string().min(1),
  url: z.url(),
  /**
   * The workflow file, e.g. `.github/workflows/deploy.yml` (AI-726); absent when not known
   * (events recorded before it).
   */
  path: z.string().max(300).optional(),
  /** The run is on the repo's default branch (AI-726); absent when not known. */
  onDefaultBranch: z.boolean().optional(),
  /** AI-1113: the repo the run's code comes from (a fork's PR differs); absent or null when not known. */
  headRepo: RepoName.nullable().optional(),
  /**
   * AI-1299: when the run was created (a re-run keeps it); absent or null when not known. The
   * secrets check compares it with a closed PR's `closedAt`.
   */
  createdAt: Timestamp.nullable().optional(),
  /**
   * AI-1515: when this attempt of the run started, and when it finished (null until it has); absent
   * when not known.
   */
  startedAt: Timestamp.nullable().optional(),
  finishedAt: Timestamp.nullable().optional(),
  /**
   * AI-1433: this control plane's own App started this attempt of the run (a re-run by anyone else
   * doesn't count); absent when not known.
   */
  startedByControlPlane: z.boolean().optional(),
});
export type WorkflowRun = z.infer<typeof WorkflowRun>;

/**
 * AI-1495: one job of a CI workflow run. `queued`: it waits for a machine. `held`: it waits for
 * something else first, such as an approval.
 */
export const WorkflowJob = z.object({
  /** A called workflow's job is named "<calling job> / <job>". */
  name: z.string().max(500),
  status: z.enum(["queued", "held", "in_progress", "completed"]),
  /** The host skipped it: its condition was false. */
  skipped: z.boolean(),
  createdAt: Timestamp.nullable(),
});
export type WorkflowJob = z.infer<typeof WorkflowJob>;

/** A CI workflow run just started on a repo's default branch. */
export const WorkflowDispatch = z.object({
  id: z.string().min(1),
  url: z.url(),
});
export type WorkflowDispatch = z.infer<typeof WorkflowDispatch>;

/**
 * AI-1276: a workflow run waiting on a deployment check, such as the secrets check. `waitingSince`
 * is the run's last status change; `prNumbers` are the same-repo PRs the host links to the run.
 */
export const WaitingWorkflowRun = z.object({
  id: z.string().regex(/^[0-9]{1,20}$/),
  waitingSince: Timestamp,
  prNumbers: z.array(z.number().int().positive()).max(100),
});
export type WaitingWorkflowRun = z.infer<typeof WaitingWorkflowRun>;

/**
 * AI-1451 (ADR-0720): the environment a PR's Terraform plan run waits in for Andy, its only
 * reviewer, and the name of the check that waits. It holds no secrets.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const PLAN_APPROVAL_ENVIRONMENT = "plan-approval";
/** ADR-0622: the environment a PR's Terraform plan reads its identity and secrets from. */
export const PLAN_ENVIRONMENT = "plan";
/** ADR-0658: the environment merged Terraform changes that need no approval apply in. */
export const APPLY_ENVIRONMENT = "apply";
/** ADR-0658: the environment every other merged Terraform change waits in for Andy. */
export const APPLY_APPROVAL_ENVIRONMENT = "apply-approval";
/**
 * AI-1483 (ADR-0734): the environments the App creates for a repo that uses Terraform. Each
 * approval comes before the environment it guards.
 * @public Used by @andy/domain and apps/api through `exports.gen.ts`, which knip does not follow.
 */
export const TERRAFORM_ENVIRONMENTS = [
  PLAN_APPROVAL_ENVIRONMENT,
  PLAN_ENVIRONMENT,
  APPLY_APPROVAL_ENVIRONMENT,
  APPLY_ENVIRONMENT,
] as const;
/** @public Used by @andy/domain and apps/api through `exports.gen.ts`, as above. */
export type TerraformEnvironment = (typeof TERRAFORM_ENVIRONMENTS)[number];

/**
 * AI-1451: one answer a reviewer gave to a workflow run waiting on environments that need a
 * review. `by` is the reviewer's login; `byPerson` is false for an app, a bot or an unknown one.
 */
export const RunApproval = z.object({
  state: z.enum(["approved", "rejected", "pending"]),
  environments: z.array(z.string().min(1)),
  by: z.string().nullable(),
  byPerson: z.boolean(),
});
export type RunApproval = z.infer<typeof RunApproval>;

/** A short-lived token for one repo (contents + pull requests write), e.g. for a CI job. */
export const RepoToken = z.object({
  token: z.string().min(1),
  expiresAt: Timestamp,
  /** Git author name the token acts as, e.g. "andy-intelligence[bot]". */
  actor: z.string().min(1),
});
export type RepoToken = z.infer<typeof RepoToken>;

/**
 * Our App on the code host (ADR-0043): identifiers plus the two secrets. Created once from
 * the UI; the adapter keeps the secrets in a secret store, never next to the identifiers.
 */
export const CodeHostConnection = z.object({
  appId: z.string().regex(/^[0-9]+$/),
  slug: z.string().min(1),
  clientId: z.string().min(1),
  owner: z.string().min(1),
  privateKey: z.string().min(1),
  webhookSecret: z.string().min(1),
  connectedAt: Timestamp,
});
export type CodeHostConnection = z.infer<typeof CodeHostConnection>;

/** The code host's delivery ID; also the record's document ID, so no slashes. */
export const DeliveryId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

const CodeHostEventBase = z.object({
  deliveryId: DeliveryId,
  projectId: Id,
  repo: RepoName,
  /** Vendor action, e.g. "opened", "closed", "completed". */
  action: z.string().max(64),
  receivedAt: Timestamp,
});

/** A push to a branch (AI-72: the default branch moving queues sync runs). */
export const BranchPush = z.object({
  /** The branch name, without `refs/heads/`. */
  branch: z.string().min(1).max(256),
  /** The commit the branch now points at. */
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  /** Whether `branch` is the repo's default branch. */
  defaultBranch: z.boolean(),
});
export type BranchPush = z.infer<typeof BranchPush>;

/**
 * AI-1519: who changed a pull request and what, on a label, a description edit or a push. `owner`
 * is the repo's owner; `bot` is any app or workflow, and anyone whose kind isn't known.
 */
export const PullRequestChange = z.object({
  by: z.enum(["owner", "person", "bot"]),
  /** When the code host made the change, to order deliveries that arrive out of order. */
  at: Timestamp,
  /** The label added or removed; null for any other change. */
  label: z.string().max(100).nullable(),
  /** The description changed (not only the title). */
  description: z.boolean(),
  /** The labels on the pull request right after the change, capped. */
  labels: z.array(z.string().max(100)).max(100),
});
export type PullRequestChange = z.infer<typeof PullRequestChange>;

/** One webhook delivery about a registered repo, normalized. Idempotent by `deliveryId`. */
export const CodeHostEvent = z.discriminatedUnion("kind", [
  CodeHostEventBase.extend({
    kind: z.literal("pull_request"),
    pullRequest: PullRequest,
    /** Set on labels, edits and pushes; absent on other actions and events recorded before it. */
    change: PullRequestChange.optional(),
  }),
  CodeHostEventBase.extend({ kind: z.literal("check_run"), checkRun: CheckRun }),
  CodeHostEventBase.extend({ kind: z.literal("workflow_run"), workflowRun: WorkflowRun }),
  CodeHostEventBase.extend({ kind: z.literal("push"), push: BranchPush }),
]);
export type CodeHostEvent = z.infer<typeof CodeHostEvent>;
/** @public Used by @andy/domain and apps/api through `exports.gen.ts`, which knip does not follow. */
export type PullRequestEvent = Extract<CodeHostEvent, { kind: "pull_request" }>;
