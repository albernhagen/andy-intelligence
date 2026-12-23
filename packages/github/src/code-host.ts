import { createHash } from "node:crypto";
import {
  type CallWatch,
  EtagCache,
  GitHubApiLimit,
  type GitHubCall,
  watchCalls,
} from "./api-limit";
import {
  AGENT_TOKEN_ENVIRONMENT,
  AGENT_TOKEN_SECRET,
  AgentTokenTarget,
  AppAccess,
  type AgentTokenWrite,
  assertSettingSubpath,
  assertSettingWrite,
  type RepoSettingMethod,
  BaselineProposal,
  ChangedFile,
  ChangedPatch,
  CHANGED_PATCH_MAX,
  DocsCommit,
  FileProposal,
  CheckAnnotation,
  CommitCheck,
  HeadCheck,
  PullRequest,
  PullRequestDetails,
  PullRequestCommit,
  RANGE_COMMITS_MAX,
  RangeCommit,
  type CommitRange,
  OpenPullRequest,
  ProposedPullRequest,
  Repo,
  RepoName,
  RepoToken,
  WorkflowDispatch,
  RequiredCheck,
  WorkflowRun,
  type CheckConclusion,
  type RepoSettingRead,
  type UpdateBranchResult,
  type CodeHost,
  type Listing,
  RELEASE_TAG_PATTERN,
  REVIEW_BOT_LOGIN,
  REVIEW_DEFERRED_LABEL,
  REVIEW_COMMENT_PAGES,
  type ReleaseTagResult,
  descriptionFirstLine,
  DependencyAlertSeverity,
  HostDependencyAlert,
  type DependencyAlertListing,
  type ImageScanListing,
} from "@andy/contracts";
import {
  IMAGE_SCAN_ARTIFACT,
  IMAGE_SCAN_FILE,
  IMAGE_SCAN_FILE_MAX,
  IMAGE_SCAN_PAGES,
  IMAGE_SCAN_ZIP_MAX,
  pickImageScanArtifact,
  readZipEntry,
  toImageScanListing,
} from "./image-scan";
import { sealSecret } from "./seal";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/core";

export interface GitHubAppCredentials {
  appId: string;
  /** App slug, for the git author name `<slug>[bot]`. */
  slug: string;
  /** PEM private key of the GitHub App (Secret Manager in prod; ADR-0043). */
  privateKey: string;
}

/** A workflow file name in `.github/workflows/`, e.g. `agent-run.yml`. */
const WORKFLOW_FILE = /^[A-Za-z0-9._-]{1,100}\.ya?ml$/;
/** A branch name safe to put in a ref path: no `..`, no leading or trailing slash. */
const SAFE_BRANCH = /^(?!.*\.\.)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

const CONCLUSIONS: readonly string[] = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
];
/**
 * AI-607 (ADR-0222): GitHub's `mergeable_state` as a conflict fact. `dirty` is a merge conflict;
 * `unknown` (or absent) means GitHub hasn't computed it yet; anything else has no conflict.
 */
export function conflictsOf(state: string | null | undefined): boolean | null {
  if (!state || state === "unknown") return null;
  return state === "dirty";
}

/**
 * AI-607: reads of one PR while GitHub still computes `mergeable_state` (`unknown`), so a conflict
 * right after main moves isn't missed; each re-read waits `mergeableRetryMs` (ADR-0028, ADR-0191).
 */
export const MAX_MERGEABLE_READS = 3;

const toConclusion = (c: string): CheckConclusion =>
  (CONCLUSIONS.includes(c) ? c : "other") as CheckConclusion;

/** Caps on listing (ADR-0028): installations scanned and repos returned. */
const MAX_INSTALLATIONS = 10;
const MAX_REPOS = 100;
/** Caps on the gate's reads (ADR-0028); a longer listing comes back `complete: false`. */
const PER_PAGE = 100;
/** GitHub's compare lists at most this many changed files (AI-1163). */
const COMPARE_FILES_MAX = 300;
const MAX_FILE_PAGES = 3;
/** Pages of check runs read per commit (AI-530): a busy main's head carries more than 100. */
const MAX_CHECK_PAGES = 5;
/** Names read one by one per commit (AI-530); more comes back incomplete. */
const MAX_NAMED_CHECKS = 30;
/** GitHub lists at most 250 commits on a PR: three pages cover them. */
const MAX_COMMIT_PAGES = 3;
/** AI-574: how long a repo's installation ID is reused before it is looked up again. */
export const INSTALLATION_CACHE_MS = 5 * 60_000;
/** AI-574: how long a found repo (its default branch, visibility) is reused; "not found" never is. */
export const REPO_CACHE_MS = 60_000;
/** AI-574: how long a branch's required checks are reused (rules change rarely; a merge re-judges). */
export const REQUIRED_CHECKS_CACHE_MS = 60_000;
/** AI-574: how long a compare of two commits is kept (commits never change). */
const COMPARE_CACHE_MS = 10 * 60_000;
/** AI-574: at most this many entries per read cache; the oldest goes first. */
const MAX_CACHE_ENTRIES = 500;
/** AI-574: GitHub's remaining quota is logged once it drops below this share of the limit. */
export const LOW_QUOTA_SHARE = 0.2;
/** AI-574: at most one low-quota log line per resource per this long. */
const QUOTA_LOG_EVERY_MS = 60_000;
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The PR's trial merge commit (refs/pull/N/merge, AI-991) when the PR is open into the default
 * branch at `head` and GitHub found it mergeable; null otherwise (no trial merge exists).
 */
function trialMergeSha(
  pr: {
    state: string;
    mergeable?: boolean | null;
    merge_commit_sha: string | null;
    head: { sha: string };
    base: { ref: string; repo: { default_branch?: string } };
  },
  head: string,
): string | null {
  if (pr.state !== "open" || pr.head.sha !== head || pr.mergeable !== true) return null;
  if (pr.base.ref !== pr.base.repo.default_branch) return null;
  const sha = pr.merge_commit_sha;
  return sha && FULL_SHA.test(sha) ? sha : null;
}

function hostLog(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "github-code-host", ...fields }));
}

/** A small map with an expiry per entry and a size cap (oldest out first). */
class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; until: number }>();
  constructor(private readonly now: () => number) {}

  get(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.until <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    this.entries.delete(key);
    const oldest = this.entries.keys().next();
    if (this.entries.size >= MAX_CACHE_ENTRIES && !oldest.done) this.entries.delete(oldest.value);
    this.entries.set(key, { value, until: this.now() + ttlMs });
  }
}

/**
 * AI-448: the permissions only the settings reader and writer may carry (ADR-0173, R-AI-429);
 * the default installation token is minted without them.
 */
const SETTINGS_PERMISSIONS = ["administration", "issues", "security_events"];

function grantedPermissions(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== "object") return null;
  const out: Record<string, string> = {};
  for (const [name, level] of Object.entries(raw)) {
    if (typeof level === "string") out[name] = level;
  }
  return out;
}

type RepoClient = { octokit: Octokit; repo: { owner: string; repo: string } };
type GitHubRepo = { full_name: string; default_branch: string; private: boolean; html_url: string };

/**
 * A file's patch with each hunk header's line numbers left out (AI-388): merging an unrelated
 * default branch into the PR moves its hunks but leaves their lines the same.
 */
export const ownPatch = (patch: string | undefined): string =>
  (patch ?? "").replace(/^@@ [^@]* @@.*$/gm, "@@");

const toRepo = (r: GitHubRepo) =>
  Repo.parse({
    fullName: r.full_name,
    defaultBranch: r.default_branch,
    private: r.private,
    url: r.html_url,
  });

/**
 * CodeHost on a GitHub App. App-level calls use the App's JWT; repo reads use a short-lived
 * installation token (cached by @octokit/auth-app until shortly before it expires).
 */
/** Most bytes of a check's log read before it is given up (ADR-0028). */
export const MAX_CHECK_LOG_BYTES = 20 * 1024 * 1024;

/** The end of a response body, read as a stream; "" when it failed or is over the byte cap. */
async function readTail(res: Response, maxChars: number): Promise<string> {
  if (!res.ok || !res.body) return "";
  // A character is at most 4 bytes, so the last maxChars characters are within this many bytes.
  const keep = maxChars * 4;
  let tail = new Uint8Array(0);
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_CHECK_LOG_BYTES) {
      await reader.cancel();
      return "";
    }
    const joined = new Uint8Array(Math.min(keep, tail.byteLength + value.byteLength));
    const all = tail.byteLength + value.byteLength;
    const skip = all - joined.byteLength;
    if (skip < tail.byteLength) {
      joined.set(tail.subarray(skip), 0);
      joined.set(value, tail.byteLength - skip);
    } else {
      joined.set(value.subarray(skip - tail.byteLength), 0);
    }
    tail = joined;
  }
  return new TextDecoder().decode(tail);
}

type GitHubAlert = {
  number?: unknown;
  html_url?: unknown;
  dependency?: { package?: { name?: unknown; ecosystem?: unknown }; manifest_path?: unknown };
  security_advisory?: {
    ghsa_id?: unknown;
    cve_id?: unknown;
    summary?: unknown;
    severity?: unknown;
  };
  security_vulnerability?: {
    severity?: unknown;
    first_patched_version?: { identifier?: unknown } | null;
  };
};

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** One alert from the host's answer; null when it lacks what Needs-you shows. */
export function toDependencyAlert(raw: unknown): HostDependencyAlert | null {
  const a = raw as GitHubAlert;
  const severity = DependencyAlertSeverity.safeParse(
    a.security_vulnerability?.severity ?? a.security_advisory?.severity,
  );
  const parsed = HostDependencyAlert.safeParse({
    number: a.number,
    url: a.html_url,
    severity: severity.success ? severity.data : undefined,
    packageName: str(a.dependency?.package?.name),
    ecosystem: str(a.dependency?.package?.ecosystem) ?? "",
    manifestPath: str(a.dependency?.manifest_path),
    advisoryId: str(a.security_advisory?.ghsa_id) ?? "",
    cveId: str(a.security_advisory?.cve_id),
    summary: (str(a.security_advisory?.summary) ?? "").slice(0, 500),
    patchedVersion: str(a.security_vulnerability?.first_patched_version?.identifier),
  });
  return parsed.success ? parsed.data : null;
}

/** Pages of 100 open PRs `listOpenPullRequests` reads at most (AI-484, ADR-0028). */
export const OPEN_PR_PAGES = 5;

/** Open dependency alerts read per repo: one page (AI-498, ADR-0028). */
const ALERTS_PER_PAGE = 100;

/** Whether a PR's head repo is its base repo (a fork's isn't; a deleted fork has none). */
function sameRepo(head: { full_name: string } | null | undefined, base: string): boolean {
  return head?.full_name === base;
}

export class GitHubCodeHost implements CodeHost {
  private readonly octokit: Octokit;
  private readonly request: { fetch?: typeof fetch; timeout: number };
  // AI-574: reads that are safe to reuse, so a burst of CI webhooks spends less of the quota.
  private readonly installations: TtlCache<number>;
  /** AI-448: each installation's granted permissions, refreshed with every installation read. */
  private readonly grants = new Map<number, Record<string, string>>();
  private readonly settingsWriteRefused: string | null;
  private readonly repos: TtlCache<Repo>;
  private readonly requiredChecks: TtlCache<RequiredCheck[]>;
  private readonly compares: TtlCache<boolean>;
  private readonly quotaLoggedAt = new Map<string, number>();
  private readonly calls: CallWatch;
  /** AI-618: each repo's last read image scan list by artifact id, so an unchanged one isn't downloaded again. */
  private readonly imageScans = new Map<
    string,
    { artifactId: number; listing: ImageScanListing }
  >();

  constructor(
    private readonly credentials: GitHubAppCredentials,
    /** Test seam: a fetch stand-in. */
    fetchImpl?: typeof fetch,
    /** Test seam: the clock the read caches use. */
    private readonly now: () => number = Date.now,
    /**
     * AI-917: the installation limit's state (shared per server, so a limit seen by one caller
     * stops the others) and the per-call report for the call count.
     */
    options: {
      limit?: GitHubApiLimit;
      onCall?: (call: GitHubCall) => void;
      /** AI-448: the platform files source repo (`owner/name`); `writeRepoSetting` refuses it. */
      settingsWriteRefused?: string;
    } = {},
  ) {
    this.settingsWriteRefused = options.settingsWriteRefused?.toLowerCase() ?? null;
    this.installations = new TtlCache(now);
    this.repos = new TtlCache(now);
    this.requiredChecks = new TtlCache(now);
    this.compares = new TtlCache(now);
    this.request = { ...(fetchImpl ? { fetch: fetchImpl } : {}), timeout: 10_000 };
    this.octokit = new Octokit({
      authStrategy: createAppAuth,
      auth: { appId: credentials.appId, privateKey: credentials.privateKey },
      request: this.request,
    });
    this.calls = {
      limit: options.limit ?? new GitHubApiLimit(now),
      etags: new EtagCache(),
      ...(options.onCall ? { onCall: options.onCall } : {}),
    };
    watchCalls(this.octokit, null, this.calls);
  }

  /** AI-917: when the App's installation limit lets calls resume, or null when it isn't used up. */
  rateLimitedUntil(): Date | null {
    return this.calls.limit.limitedUntil();
  }

  async getRepo(fullName: string): Promise<Repo | null> {
    const key = fullName.toLowerCase();
    const cached = this.repos.get(key);
    if (cached) return { ...cached };
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    const res = await this.notFoundAsNull(async () =>
      (await this.asInstallation(installationId)).request("GET /repos/{owner}/{repo}", {
        owner,
        repo,
      }),
    );
    if (!res) return null;
    const found = toRepo(res.data);
    this.repos.set(key, found, REPO_CACHE_MS);
    return { ...found };
  }

  async listInstalledRepos(): Promise<Repo[]> {
    const installations = await this.octokit.request("GET /app/installations", {
      per_page: MAX_INSTALLATIONS,
    });
    const repos: Repo[] = [];
    for (const installation of installations.data) {
      const granted = grantedPermissions(installation.permissions);
      if (granted) this.grants.set(installation.id, granted);
      const res = await (
        await this.asInstallation(installation.id)
      ).request("GET /installation/repositories", { per_page: MAX_REPOS });
      repos.push(...res.data.repositories.map(toRepo));
    }
    return repos.sort((a, b) => a.fullName.localeCompare(b.fullName)).slice(0, MAX_REPOS);
  }

  async issueRepoToken(fullName: string): Promise<RepoToken | null> {
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const res = await this.octokit.request(
      "POST /app/installations/{installation_id}/access_tokens",
      {
        installation_id: installationId,
        repositories: [fullName.split("/")[1]!],
        permissions: { contents: "write", pull_requests: "write" },
      },
    );
    return RepoToken.parse({
      token: res.data.token,
      expiresAt: res.data.expires_at,
      actor: `${this.credentials.slug}[bot]`,
    });
  }

  async dispatchWorkflow(
    fullName: string,
    workflow: string,
    inputs: Record<string, string>,
  ): Promise<WorkflowDispatch | null> {
    if (!WORKFLOW_FILE.test(workflow)) throw new Error(`not a workflow file name: ${workflow}`);
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const [owner, name] = repo.fullName.split("/") as [string, string];
    // Needs the App's Actions write. Only with `return_run_details` does GitHub answer 200 with
    // the new run's ID and URLs; without it, 204 and no body (GitHub changelog 2026-02-19).
    const res = await (
      await this.asInstallation(installationId)
    ).request("POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches", {
      owner,
      repo: name,
      workflow_id: workflow,
      ref: repo.defaultBranch,
      inputs,
      return_run_details: true,
    });
    const data = res.data as { workflow_run_id?: number; html_url?: string } | undefined;
    if (!data?.workflow_run_id || !data.html_url) {
      throw new Error("GitHub did not return the started run's ID");
    }
    return WorkflowDispatch.parse({ id: String(data.workflow_run_id), url: data.html_url });
  }

  async getWorkflowRun(fullName: string, runId: string): Promise<WorkflowRun | null> {
    if (!/^[0-9]{1,20}$/.test(runId)) return null;
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    const res = await this.notFoundAsNull(async () =>
      (await this.asInstallation(installationId)).request(
        "GET /repos/{owner}/{repo}/actions/runs/{run_id}",
        { owner, repo, run_id: Number(runId) },
      ),
    );
    if (!res) return null;
    const r = res.data;
    return WorkflowRun.parse({
      id: String(r.id),
      name: (r.name ?? "").slice(0, 256),
      trigger: r.event,
      status: r.status === "completed" || r.status === "in_progress" ? r.status : "queued",
      conclusion: r.conclusion ? toConclusion(r.conclusion) : null,
      headBranch: r.head_branch ?? null,
      headSha: r.head_sha,
      url: r.html_url,
    });
  }

  async cancelWorkflowRun(fullName: string, runId: string): Promise<void> {
    const run = await this.getWorkflowRun(fullName, runId);
    if (!run || run.status === "completed") return;
    const installationId = (await this.installationFor(fullName))!;
    const [owner, repo] = fullName.split("/") as [string, string];
    try {
      await (
        await this.asInstallation(installationId)
      ).request("POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel", {
        owner,
        repo,
        run_id: Number(runId),
      });
    } catch (err) {
      // 409: the run finished in the meantime.
      if ((err as { status?: number }).status !== 409) throw err;
    }
  }

  /** Test seam: the wait before re-reading a PR whose `mergeable_state` is `unknown` (AI-607). */
  mergeableRetryMs = 1_000;

  async getPullRequest(fullName: string, number: number): Promise<PullRequest | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const read = () =>
      this.notFoundAsNull(() =>
        client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
          ...client.repo,
          pull_number: number,
        }),
      );
    let res = await read();
    // AI-607: GitHub computes the conflict lazily; an open PR still `unknown` is read again.
    for (let i = 1; i < MAX_MERGEABLE_READS && res?.data.state === "open"; i++) {
      if (res.data.mergeable_state !== "unknown") break;
      await new Promise((r) => setTimeout(r, this.mergeableRetryMs));
      res = await read();
    }
    if (!res) return null;
    const pr = res.data;
    return PullRequest.parse({
      number: pr.number,
      state: pr.merged ? "merged" : pr.state === "open" ? "open" : "closed",
      draft: pr.draft ?? false,
      title: pr.title.slice(0, 256),
      bodyFirstLine: descriptionFirstLine(pr.body),
      fromFork: pr.head.repo?.full_name !== pr.base.repo.full_name,
      intoDefaultBranch: pr.base.ref === pr.base.repo.default_branch,
      headRef: pr.head.ref,
      headSha: pr.head.sha,
      baseRef: pr.base.ref,
      url: pr.html_url,
      // AI-628: the PR sweep links merged PRs from here; without it the verify run skips them.
      ...(pr.merged && pr.merge_commit_sha ? { mergeSha: pr.merge_commit_sha } : {}),
      // AI-215: the merge verdict waits on `review-accepted` / `security-accepted`.
      labels: (pr.labels ?? []).slice(0, 100).map((l) => (l.name ?? "").slice(0, 100)),
      // AI-548: the merge card's diff size.
      size:
        typeof pr.changed_files === "number" &&
        typeof pr.additions === "number" &&
        typeof pr.deletions === "number"
          ? { files: pr.changed_files, additions: pr.additions, deletions: pr.deletions }
          : null,
      // AI-607 (ADR-0222): only a reported conflict syncs a PR; `unknown` (not computed yet) is null.
      conflicts: conflictsOf(pr.mergeable_state),
    });
  }

  /** The description (capped) and merge facts (AI-159); one request, as `getPullRequest`. */
  async getPullRequestDetails(
    fullName: string,
    number: number,
  ): Promise<PullRequestDetails | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    if (!res) return null;
    const pr = res.data;
    return PullRequestDetails.parse({
      body: (pr.body ?? "").slice(0, 20_000),
      mergedBy: pr.merged_by?.login?.slice(0, 100) ?? null,
      mergedAt: pr.merged_at ?? null,
    });
  }

  /** GitHub's own cap on a PR description. */
  private static readonly BODY_MAX = 65_536;

  /** One read and at most one write (AI-665); a description at GitHub's cap is left alone. */
  async editPullRequestBody(
    fullName: string,
    number: number,
    edit: (body: string) => string | null,
  ): Promise<"written" | "unchanged" | "missing" | "skipped"> {
    const client = await this.repoClient(fullName);
    if (!client) return "missing";
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    if (!res) return "missing";
    const body = res.data.body ?? "";
    if (body.length >= GitHubCodeHost.BODY_MAX) return "skipped";
    const next = edit(body);
    if (next === null || next.length > GitHubCodeHost.BODY_MAX) return "skipped";
    if (next === body) return "unchanged";
    await client.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...client.repo,
      pull_number: number,
      body: next,
    });
    return "written";
  }

  /**
   * AI-881: GitHub's REST API can't change a PR's draft state, so this uses the GraphQL
   * mutations `convertPullRequestToDraft` and `markPullRequestReadyForReview` on its node ID.
   */
  async setPullRequestDraft(
    fullName: string,
    number: number,
    draft: boolean,
  ): Promise<"written" | "unchanged" | "missing"> {
    const client = await this.repoClient(fullName);
    if (!client) return "missing";
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    if (!res || res.data.state !== "open") return "missing";
    if (Boolean(res.data.draft) === draft) return "unchanged";
    const mutation = draft
      ? "mutation($id: ID!) { convertPullRequestToDraft(input: { pullRequestId: $id }) { clientMutationId } }"
      : "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { clientMutationId } }";
    await client.octokit.graphql(mutation, { id: res.data.node_id });
    return "written";
  }

  async listChangedFiles(fullName: string, number: number): Promise<Listing<ChangedFile>> {
    const client = await this.repoClient(fullName);
    if (!client) return { items: [], complete: true };
    const items: ChangedFile[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
        { ...client.repo, pull_number: number, per_page: PER_PAGE, page },
      );
      items.push(
        ...res.data.map((f) =>
          ChangedFile.parse({
            path: f.filename,
            previousPath: f.previous_filename ?? null,
            additions: f.additions,
            deletions: f.deletions,
          }),
        ),
      );
      if (res.data.length < PER_PAGE) return { items, complete: true };
    }
    return { items, complete: false };
  }

  async listChangedPatches(fullName: string, number: number): Promise<Listing<ChangedPatch>> {
    const client = await this.repoClient(fullName);
    if (!client) return { items: [], complete: true };
    const items: ChangedPatch[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
        { ...client.repo, pull_number: number, per_page: PER_PAGE, page },
      );
      for (const f of res.data) {
        // GitHub leaves `patch` out of binary and very large files; a long one is dropped too.
        const patch = f.patch !== undefined && f.patch.length <= CHANGED_PATCH_MAX ? f.patch : null;
        items.push(
          ChangedPatch.parse({
            path: f.filename,
            previousPath: f.previous_filename ?? null,
            patch,
          }),
        );
      }
      if (res.data.length < PER_PAGE) return { items, complete: true };
    }
    return { items, complete: false };
  }

  async mergeChangesNothing(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<boolean | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const pr = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    const trial = pr ? trialMergeSha(pr.data, expectedHeadSha) : null;
    if (!pr || !trial) return null;
    const base = pr.data.base;
    const merge = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/git/commits/{commit_sha}", {
        ...client.repo,
        commit_sha: trial,
      }),
    );
    // Its parents: the default branch's tip it was made on, then the PR's head.
    const [onto, head, ...more] = merge?.data.parents.map((p) => p.sha) ?? [];
    if (!merge || !onto || head !== expectedHeadSha || more.length) return null;
    const branch = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/branches/{branch}", {
        ...client.repo,
        branch: base.ref,
      }),
    );
    // A trial merge on an older tip is stale: the branch may have moved away from the change.
    if (!branch || branch.data.commit.sha !== onto) return null;
    return merge.data.tree.sha === branch.data.commit.commit.tree.sha;
  }

  async listHeadChecks(
    fullName: string,
    sha: string,
    names?: readonly string[],
  ): Promise<Listing<HeadCheck>> {
    const client = await this.repoClient(fullName);
    if (!client) return { items: [], complete: true };
    if (names === undefined) return this.readCheckRuns(client, sha, undefined);
    // One small query per name (AI-530): a busy commit's full listing outgrows any page cap.
    const wanted = [...new Set(names)];
    if (wanted.length > MAX_NAMED_CHECKS) return { items: [], complete: false };
    const listings = await Promise.all(wanted.map((name) => this.readCheckRuns(client, sha, name)));
    return {
      items: listings.flatMap((l) => l.items),
      complete: listings.every((l) => l.complete),
    };
  }

  private async readCheckRuns(
    client: RepoClient,
    sha: string,
    checkName: string | undefined,
  ): Promise<Listing<HeadCheck>> {
    // Keyed by run id: a run created or re-run mid-read shifts the pages, so one can repeat.
    const byId = new Map<number | bigint, HeadCheck>();
    const listing = (complete: boolean) => ({ items: [...byId.values()], complete });
    for (let page = 1; page <= MAX_CHECK_PAGES; page++) {
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
        {
          ...client.repo,
          ref: sha,
          filter: "latest",
          per_page: PER_PAGE,
          page,
          ...(checkName === undefined ? {} : { check_name: checkName }),
        },
      );
      for (const c of res.data.check_runs) {
        byId.set(
          c.id,
          HeadCheck.parse({
            name: c.name.slice(0, 256),
            status: c.status === "completed" || c.status === "in_progress" ? c.status : "queued",
            conclusion: c.conclusion ? toConclusion(c.conclusion) : null,
            sourceId: c.app ? String(c.app.id) : null,
            id: c.id,
            url: c.html_url?.startsWith("https://") ? c.html_url : undefined,
            ...(c.completed_at ? { completedAt: new Date(c.completed_at).toISOString() } : {}),
          }),
        );
      }
      // Complete only when every page was full up to the total and no run repeated: a short page
      // or a repeat means runs moved between pages, so one may be missing.
      const read = (page - 1) * PER_PAGE + res.data.check_runs.length;
      if (read >= res.data.total_count) return listing(byId.size === read);
      if (res.data.check_runs.length < PER_PAGE) return listing(false);
    }
    return listing(false);
  }

  /** One page of the check run's annotations (AI-548); a missing check answers null. */
  async checkAnnotations(fullName: string, checkId: number): Promise<CheckAnnotation[] | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations", {
        ...client.repo,
        check_run_id: checkId,
        per_page: 50,
      }),
    );
    if (!res) return null;
    return res.data.slice(0, 50).map((a) =>
      CheckAnnotation.parse({
        title: (a.title ?? "").slice(0, 256),
        message: (a.message ?? "").slice(0, 1000),
      }),
    );
  }

  async checkLog(fullName: string, checkId: number, maxChars: number): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // An Actions check run's id is its job's id. Any failure (another app's check, an expired or
    // oversized log) falls back to the check's own summary.
    const log = await this.jobLog(client, checkId, maxChars);
    if (log !== null) return log;
    const check = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/check-runs/{check_run_id}", {
        ...client.repo,
        check_run_id: checkId,
      }),
    );
    const out = check?.data.output;
    const text = [out?.title, out?.summary, out?.text].filter(Boolean).join("\n\n");
    return text.trim() === "" ? null : text.slice(-maxChars);
  }

  /**
   * The end of a job's log, or null. GitHub answers with a redirect to the log file: it is read as
   * a stream, keeping only the end, and dropped past MAX_CHECK_LOG_BYTES (ADR-0028: the PR's or
   * the task's own code writes the log). Never throws.
   */
  private async jobLog(
    client: RepoClient,
    jobId: number,
    maxChars: number,
  ): Promise<string | null> {
    try {
      const signal = AbortSignal.timeout(20_000);
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
        { ...client.repo, job_id: jobId, request: { signal, redirect: "manual" } },
      );
      const location = res.headers.location;
      const text =
        typeof location === "string" && location.startsWith("https://")
          ? await readTail(await (this.request.fetch ?? fetch)(location, { signal }), maxChars)
          : typeof res.data === "string"
            ? res.data
            : "";
      return text.trim() === "" ? null : text.slice(-maxChars);
    } catch {
      return null;
    }
  }

  /**
   * AI-647: one page of the run's latest jobs, then the first failed job's log (else the last
   * job's): two calls and the log file. Never throws: a failed read answers null.
   */
  async workflowRunLog(fullName: string, runId: string, maxChars: number): Promise<string | null> {
    if (!/^[0-9]{1,20}$/.test(runId)) return null;
    const client = await this.repoClient(fullName);
    if (!client) return null;
    try {
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/actions/runs/{run_id}/jobs",
        { ...client.repo, run_id: Number(runId), filter: "latest", per_page: PER_PAGE },
      );
      const jobs = res.data.jobs;
      const job = jobs.find((j) => j.conclusion === "failure") ?? jobs.at(-1);
      return job ? await this.jobLog(client, Number(job.id), maxChars) : null;
    } catch {
      return null;
    }
  }

  async rerunCheck(fullName: string, checkId: number): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    // An Actions check run's id is its job's id: re-running the job re-runs the check (and the
    // jobs that need it). GitHub refuses another app's check, or a job whose run is still busy.
    try {
      await client.octokit.request("POST /repos/{owner}/{repo}/actions/jobs/{job_id}/rerun", {
        ...client.repo,
        job_id: checkId,
      });
      return true;
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 403 || status === 404 || status === 409 || status === 422) return false;
      throw err;
    }
  }

  async postCheck(fullName: string, sha: string, check: CommitCheck): Promise<boolean> {
    if (!FULL_SHA.test(sha)) throw new Error("unexpected commit sha");
    const c = CommitCheck.parse(check);
    const client = await this.repoClient(fullName);
    if (!client) return false;
    // Each post is a new check run on the commit; GitHub shows (and branch rules read) the newest
    // run of a name, so no run id is stored. Needs the App's Checks write permission.
    await client.octokit.request("POST /repos/{owner}/{repo}/check-runs", {
      ...client.repo,
      name: c.name,
      head_sha: sha,
      status: c.status,
      ...(c.conclusion ? { conclusion: c.conclusion } : {}),
      ...(c.detailsUrl ? { details_url: c.detailsUrl } : {}),
      output: { title: c.title, summary: c.summary },
    });
    return true;
  }

  async reviewComment(
    fullName: string,
    number: number,
    marker: string,
    maxChars: number,
  ): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client || marker === "") return null;
    // Oldest first; a review's sticky comment is usually early, but a later one wins.
    let found: string | null = null;
    for (let page = 1; page <= REVIEW_COMMENT_PAGES; page++) {
      const res = await this.notFoundAsNull(() =>
        client.octokit.request("GET /repos/{owner}/{repo}/issues/{issue_number}/comments", {
          ...client.repo,
          issue_number: number,
          per_page: PER_PAGE,
          page,
        }),
      );
      if (!res) return null;
      for (const c of res.data) {
        const body = c.body ?? "";
        if (c.user?.login === REVIEW_BOT_LOGIN && body.startsWith(marker)) found = body;
      }
      if (res.data.length < PER_PAGE) break;
    }
    return found === null ? null : found.slice(-maxChars);
  }

  async markReviewDeferred(fullName: string, number: number, comment: string): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    // The comment first: the label's run reads it to name the follow-up tickets (ADR-0481).
    const posted = await this.notFoundAsNull(() =>
      client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...client.repo,
        issue_number: number,
        body: comment,
      }),
    );
    if (!posted) return false;
    const labelled = await this.notFoundAsNull(() =>
      client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/labels", {
        ...client.repo,
        issue_number: number,
        labels: [REVIEW_DEFERRED_LABEL],
      }),
    );
    return labelled !== null;
  }

  async listRequiredChecks(fullName: string, branch: string): Promise<RequiredCheck[]> {
    const key = `${fullName.toLowerCase()}#${branch}`;
    const cached = this.requiredChecks.get(key);
    if (cached) return [...cached];
    const client = await this.repoClient(fullName);
    if (!client) return [];
    const res = await client.octokit.request("GET /repos/{owner}/{repo}/rules/branches/{branch}", {
      ...client.repo,
      branch,
      per_page: PER_PAGE,
    });
    const required = res.data.flatMap((rule) => {
      if (rule.type === "required_status_checks") {
        return rule.parameters!.required_status_checks.map((c) =>
          RequiredCheck.parse({
            name: c.context,
            sourceId: c.integration_id === undefined ? null : String(c.integration_id),
          }),
        );
      }
      // AI-1124: a code_scanning rule blocks the merge on its tool's results, reported as a check
      // run named after the tool (e.g. `CodeQL`) by GitHub's own code scanning reporter.
      if (rule.type === "code_scanning") {
        return (rule.parameters?.code_scanning_tools ?? []).map((t) =>
          RequiredCheck.parse({ name: t.tool, sourceId: null, codeScanning: true }),
        );
      }
      return [];
    });
    this.requiredChecks.set(key, required, REQUIRED_CHECKS_CACHE_MS);
    return required;
  }

  async listPullRequestCommits(
    fullName: string,
    number: number,
  ): Promise<Listing<PullRequestCommit>> {
    const client = await this.repoClient(fullName);
    if (!client) return { items: [], complete: true };
    const items: PullRequestCommit[] = [];
    for (let page = 1; page <= MAX_COMMIT_PAGES; page++) {
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits",
        { ...client.repo, pull_number: number, per_page: PER_PAGE, page },
      );
      items.push(
        ...res.data.map((c) =>
          PullRequestCommit.parse({
            sha: c.sha,
            // Commits by the publish job's git identity have no linked account: the name says it.
            author: c.author?.login ?? c.commit.author?.name ?? null,
            // AI-978: GitHub checked the signature (the App's API commits and its update-branch
            // merges are signed by GitHub) and the author is a linked account, not a typed name.
            verified: c.commit.verification?.verified === true && Boolean(c.author?.login),
          }),
        ),
      );
      if (res.data.length < PER_PAGE) return { items, complete: true };
    }
    return { items, complete: false };
  }

  async readFile(fullName: string, path: string, ref: string): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
        ...client.repo,
        path,
        ref,
      }),
    );
    if (!res || Array.isArray(res.data) || res.data.type !== "file") return null;
    // GitHub leaves `content` empty above 1 MB: throw, so the caller doesn't read that as "empty".
    if (res.data.size > 0 && !res.data.content) throw new Error(`${path} is too large to read`);
    return Buffer.from(res.data.content, "base64").toString("utf8");
  }

  async listFiles(fullName: string, dir: string, ref: string): Promise<string[] | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // A folder listing returns at most 1,000 entries; ADR folders stay far below that.
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
        ...client.repo,
        path: dir,
        ref,
      }),
    );
    if (!res || !Array.isArray(res.data)) return null;
    return res.data
      .filter((entry) => entry.type === "file")
      .map((entry) => entry.name)
      .sort();
  }

  async listTree(
    fullName: string,
    ref: string,
  ): Promise<{ paths: string[]; truncated: boolean } | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // One call; the host cuts a very large tree (about 100,000 entries) and says so.
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
        ...client.repo,
        tree_sha: ref,
        recursive: "1",
      }),
    );
    if (!res) return null;
    const paths = res.data.tree
      .filter((entry) => entry.type === "blob")
      .map((entry) => entry.path)
      .sort();
    return { paths, truncated: res.data.truncated };
  }

  async mergePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client) throw new Error(`the App isn't installed on ${fullName}`);
    const res = await client.octokit.request(
      "PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge",
      { ...client.repo, pull_number: number, sha: expectedHeadSha, merge_method: "squash" },
    );
    const sha = (res.data as { sha?: unknown }).sha;
    return typeof sha === "string" && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
  }

  async headContains(fullName: string, head: string, base: string): Promise<boolean | null> {
    // Two commits never change, so their answer is kept (AI-574); a branch name is read each time.
    const immutable = FULL_SHA.test(head) && FULL_SHA.test(base);
    const key = `${fullName.toLowerCase()}#${base}...${head}`;
    const cached = immutable ? this.compares.get(key) : undefined;
    if (cached !== undefined) return cached;
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // Compare base...head: "ahead" or "identical" means head already has every commit of base.
    // per_page 1 keeps the response small; `status` doesn't depend on the commit list.
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
        ...client.repo,
        basehead: `${base}...${head}`,
        per_page: 1,
      }),
    );
    if (!res) return null;
    const contains = res.data.status === "ahead" || res.data.status === "identical";
    if (immutable) this.compares.set(key, contains, COMPARE_CACHE_MS);
    return contains;
  }

  async updateBranch(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<UpdateBranchResult> {
    const client = await this.repoClient(fullName);
    if (!client) throw new Error(`the App isn't installed on ${fullName}`);
    try {
      // GitHub merges the base branch in (a merge commit).
      await client.octokit.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/update-branch", {
        ...client.repo,
        pull_number: number,
        expected_head_sha: expectedHeadSha,
      });
      return "updated";
    } catch (err) {
      if ((err as { status?: number }).status !== 422) throw err;
      // 422 is both a moved head ("expected head sha didn't match") and a merge conflict.
      const message = err instanceof Error ? err.message : String(err);
      return /expected head sha/i.test(message) ? "head_moved" : "conflict";
    }
  }

  async diffDigest(fullName: string, number: number): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const parts: string[] = [];
    for (let page = 1; page <= MAX_FILE_PAGES; page++) {
      const res = await client.octokit.request(
        "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
        { ...client.repo, pull_number: number, per_page: PER_PAGE, page },
      );
      for (const f of res.data) {
        // GitHub leaves `patch` out of binary and very large files, and of mode-only changes: the
        // diff can't be compared, so it isn't pinnable. Only a pure rename has no patch to show.
        if (f.patch === undefined && !(f.status === "renamed" && f.changes === 0)) return null;
        parts.push(
          JSON.stringify([f.filename, f.previous_filename ?? null, f.status, ownPatch(f.patch)]),
        );
      }
      if (res.data.length < PER_PAGE) {
        return createHash("sha256").update(parts.sort().join("\n")).digest("hex");
      }
    }
    return null;
  }

  async listCommitsBetween(
    fullName: string,
    base: string,
    head: string,
  ): Promise<CommitRange | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // One page, oldest commits first: a release longer than the cap is reported incomplete.
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/compare/{basehead}", {
        ...client.repo,
        basehead: `${base}...${head}`,
        per_page: RANGE_COMMITS_MAX,
      }),
    );
    if (!res) return null;
    const items = res.data.commits.slice(0, RANGE_COMMITS_MAX).map((c) =>
      RangeCommit.parse({
        sha: c.sha,
        title: (c.commit.message.split("\n", 1)[0] ?? "").slice(0, 256),
      }),
    );
    // AI-1163: GitHub lists at most 300 changed files on a compare; past that the list is cut.
    const listed = res.data.files ?? [];
    const paths = listed.flatMap((f) =>
      f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
    );
    return {
      status: res.data.status,
      commits: { items, complete: res.data.total_commits <= items.length },
      files: {
        items: paths.slice(0, COMPARE_FILES_MAX * 2),
        complete: listed.length < COMPARE_FILES_MAX && res.data.files !== undefined,
      },
    };
  }

  /** The branch's tip commit; null when the branch (or the App's install) is missing. */
  async branchSha(fullName: string, branch: string): Promise<string | null> {
    if (!SAFE_BRANCH.test(branch)) throw new Error("unexpected branch name");
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
        ...client.repo,
        ref: `heads/${branch}`,
      }),
    );
    return res ? res.data.object.sha : null;
  }

  /**
   * Creates the release tag `tag` at `sha` (AI-416, ADR-0168): a lightweight `refs/tags/vX.Y.Z`
   * ref. The source repo's `create-release-tags` ruleset lets the App create one; moving or
   * deleting a tag stays admin-only. "exists" when GitHub says the ref is already there.
   */
  async createReleaseTag(fullName: string, tag: string, sha: string): Promise<ReleaseTagResult> {
    if (!RELEASE_TAG_PATTERN.test(tag)) throw new Error("only vX.Y.Z tags are created");
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("unexpected commit sha");
    const client = await this.repoClient(fullName);
    if (!client) throw new Error(`the App isn't installed on ${fullName}`);
    try {
      await client.octokit.request("POST /repos/{owner}/{repo}/git/refs", {
        ...client.repo,
        ref: `refs/tags/${tag}`,
        sha,
      });
      return { result: "created", sha };
    } catch (err) {
      const { status, message } = err as { status?: number; message?: string };
      if (status === 422 && /already exists/i.test(message ?? "")) {
        return { result: "exists", sha: await this.tagCommit(client, tag) };
      }
      throw err;
    }
  }

  /** The commit a tag points at, through one annotated tag object at most; null when unclear. */
  private async tagCommit(
    client: NonNullable<Awaited<ReturnType<GitHubCodeHost["repoClient"]>>>,
    tag: string,
  ): Promise<string | null> {
    const { data: ref } = await client.octokit.request("GET /repos/{owner}/{repo}/git/ref/{ref}", {
      ...client.repo,
      ref: `tags/${tag}`,
    });
    let object = (ref as { object?: { type?: string; sha?: string } }).object;
    if (object?.type === "tag" && object.sha) {
      const { data } = await client.octokit.request(
        "GET /repos/{owner}/{repo}/git/tags/{tag_sha}",
        {
          ...client.repo,
          tag_sha: object.sha,
        },
      );
      object = (data as { object?: { type?: string; sha?: string } }).object;
    }
    return object?.type === "commit" && /^[0-9a-f]{40}$/.test(object.sha ?? "")
      ? object.sha!
      : null;
  }

  async listOpenPullRequests(
    fullName: string,
    headPrefix: string,
  ): Promise<ProposedPullRequest[] | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // Newest first, up to OPEN_PR_PAGES pages of 100 (AI-484): a repo with more open PRs than
    // that hides older ones, which the port's doc states.
    const found: ProposedPullRequest[] = [];
    for (let page = 1; page <= OPEN_PR_PAGES; page++) {
      const data = await this.openPullsPage(client, page);
      for (const pr of data) {
        if (
          pr.head.repo?.full_name === pr.base.repo.full_name &&
          pr.base.ref === pr.base.repo.default_branch &&
          pr.head.ref.startsWith(headPrefix)
        ) {
          found.push(
            ProposedPullRequest.parse({ number: pr.number, url: pr.html_url, branch: pr.head.ref }),
          );
        }
      }
      if (data.length < 100) break;
    }
    return found;
  }

  /** One page of 100 open PRs, newest first. */
  private async openPullsPage(client: RepoClient, page: number) {
    const { data } = await client.octokit.request("GET /repos/{owner}/{repo}/pulls", {
      ...client.repo,
      state: "open",
      sort: "created",
      direction: "desc",
      per_page: 100,
      page,
    });
    return data;
  }

  async listOpenPullRequestSummaries(fullName: string): Promise<Listing<OpenPullRequest> | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    // One page (AI-730, ADR-0028): the 100 newest open PRs; older ones wait for a quieter repo.
    const data = await this.openPullsPage(client, 1);
    const app = `${this.credentials.slug}[bot]`.toLowerCase();
    const items: OpenPullRequest[] = [];
    for (const pr of data) {
      const user = pr.user;
      if (!user || pr.base.ref !== pr.base.repo.default_branch) continue;
      const login = user.login;
      const kind = login.toLowerCase() === app ? "app" : user.type === "Bot" ? "bot" : "user";
      items.push(
        OpenPullRequest.parse({
          number: pr.number,
          url: pr.html_url,
          draft: pr.draft === true,
          fromFork: !sameRepo(pr.head.repo, pr.base.repo.full_name),
          headRef: pr.head.ref,
          headSha: pr.head.sha,
          bodyFirstLine: descriptionFirstLine(pr.body),
          author: login.slice(0, 100),
          authorKind: kind,
          createdAt: new Date(pr.created_at).toISOString(),
        }),
      );
    }
    return { items, complete: data.length < 100 };
  }

  async closeProposal(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    const pr = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    // Only an open PR from a branch in this repo, still at the head the caller judged.
    if (!pr || pr.data.state !== "open") return false;
    if (pr.data.head.label !== `${client.repo.owner}:${pr.data.head.ref}`) return false;
    if (pr.data.head.sha !== expectedHeadSha) return false;
    // Only the App's own commits: a fix someone pushed is never closed or deleted.
    // Only the App's own linked login counts: a commit's free-text author name could claim it.
    const { data: commits } = await client.octokit.request(
      "GET /repos/{owner}/{repo}/pulls/{pull_number}/commits",
      { ...client.repo, pull_number: number, per_page: PER_PAGE },
    );
    const app = `${this.credentials.slug}[bot]`;
    if (commits.length === 0 || commits.length >= PER_PAGE) return false;
    if (commits.some((c) => c.author?.login !== app)) return false;
    await client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
      ...client.repo,
      issue_number: number,
      body: comment,
    });
    await client.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...client.repo,
      pull_number: number,
      state: "closed",
    });
    // Best effort: a failure leaves the branch; the closed PR still names it.
    try {
      await client.octokit.request("DELETE /repos/{owner}/{repo}/git/refs/{ref}", {
        ...client.repo,
        ref: `heads/${pr.data.head.ref}`,
      });
    } catch {
      // The branch stays.
    }
    return true;
  }

  async closePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    const pr = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    // Only an open PR from a branch in this repo, still at the head the caller judged.
    if (!pr || pr.data.state !== "open") return false;
    if (pr.data.head.label !== `${client.repo.owner}:${pr.data.head.ref}`) return false;
    if (pr.data.head.sha !== expectedHeadSha) return false;
    // Close first: a failed close writes nothing, so the next sweep can't repeat the comment.
    // The branch stays: it is the bot's or the session's, never this App's to delete.
    await client.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...client.repo,
      pull_number: number,
      state: "closed",
    });
    // Best effort: the PR is closed either way.
    try {
      await client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...client.repo,
        issue_number: number,
        body: comment,
      });
    } catch (err) {
      hostLog("WARNING", "closed PR comment failed", {
        repo: fullName,
        pr: number,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    }
    return true;
  }

  async commitDocs(fullName: string, commit: DocsCommit): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    const c = DocsCommit.parse(commit);
    for (const file of c.files) {
      // The file's blob sha on the branch when it exists: GitHub needs it to replace or delete.
      const found = await this.notFoundAsNull(() =>
        client.octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
          ...client.repo,
          path: file.path,
          ref: c.branch,
        }),
      );
      const sha =
        found && !Array.isArray(found.data) && found.data.type === "file"
          ? found.data.sha
          : undefined;
      if (file.content === null) {
        if (!sha) continue;
        await client.octokit.request("DELETE /repos/{owner}/{repo}/contents/{path}", {
          ...client.repo,
          path: file.path,
          message: c.message,
          branch: c.branch,
          sha,
        });
        continue;
      }
      await client.octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
        ...client.repo,
        path: file.path,
        message: c.message,
        content: Buffer.from(file.content, "utf8").toString("base64"),
        branch: c.branch,
        ...(sha ? { sha } : {}),
      });
    }
    return true;
  }

  async proposeFile(fullName: string, proposal: FileProposal): Promise<ProposedPullRequest | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const p = FileProposal.parse(proposal);
    const { data: repo } = await client.octokit.request("GET /repos/{owner}/{repo}", client.repo);
    const base = repo.default_branch;
    const { data: ref } = await client.octokit.request(
      "GET /repos/{owner}/{repo}/git/ref/heads/{branch}",
      { ...client.repo, branch: base },
    );
    // Fails (422) when the branch exists: a proposal never writes onto someone else's branch.
    await client.octokit.request("POST /repos/{owner}/{repo}/git/refs", {
      ...client.repo,
      ref: `refs/heads/${p.branch}`,
      sha: ref.object.sha,
    });
    // The file's blob sha when it exists already: GitHub needs it to replace the file.
    const existing = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
        ...client.repo,
        path: p.path,
        ref: p.branch,
      }),
    );
    const sha =
      existing && !Array.isArray(existing.data) && existing.data.type === "file"
        ? existing.data.sha
        : undefined;
    try {
      await client.octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
        ...client.repo,
        path: p.path,
        message: p.message,
        content: Buffer.from(p.content, "utf8").toString("base64"),
        branch: p.branch,
        ...(sha ? { sha } : {}),
      });
      for (const extra of p.extraFiles ?? []) {
        const found = await this.notFoundAsNull(() =>
          client.octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
            ...client.repo,
            path: extra.path,
            ref: p.branch,
          }),
        );
        const extraSha =
          found && !Array.isArray(found.data) && found.data.type === "file"
            ? found.data.sha
            : undefined;
        await client.octokit.request("PUT /repos/{owner}/{repo}/contents/{path}", {
          ...client.repo,
          path: extra.path,
          message: p.message,
          content: Buffer.from(extra.content, "utf8").toString("base64"),
          branch: p.branch,
          ...(extraSha ? { sha: extraSha } : {}),
        });
      }
      const { data: pr } = await client.octokit.request("POST /repos/{owner}/{repo}/pulls", {
        ...client.repo,
        title: p.title,
        body: p.body,
        head: p.branch,
        base,
      });
      return ProposedPullRequest.parse({ number: pr.number, url: pr.html_url, branch: p.branch });
    } catch (err) {
      // No orphan branch: the one this call created goes again (best effort), then it fails.
      await client.octokit
        .request("DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}", {
          ...client.repo,
          branch: p.branch,
        })
        .catch(() => undefined);
      throw err;
    }
  }

  async revertPullRequest(
    fullName: string,
    number: number,
    text: { title: string; body: string },
  ): Promise<ProposedPullRequest | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    if (!res) return null;
    // GitHub's own revert: a new branch and one revert commit by the App, then a draft PR (no
    // REST twin). A draft is never offered to the merge queue (AI-947): Andy marks it ready.
    const mutation =
      "mutation($id: ID!, $title: String!, $body: String!) { revertPullRequest(input: { pullRequestId: $id, title: $title, body: $body, draft: true }) { revertPullRequest { number url headRefName } } }";
    const out = await client.octokit.graphql<{
      revertPullRequest: {
        revertPullRequest: { number: number; url: string; headRefName: string } | null;
      } | null;
    }>(mutation, { id: res.data.node_id, title: text.title, body: text.body });
    const pr = out.revertPullRequest?.revertPullRequest;
    if (!pr) throw new Error(`GitHub opened no revert of #${number} in ${fullName}`);
    return ProposedPullRequest.parse({ number: pr.number, url: pr.url, branch: pr.headRefName });
  }

  async proposeFiles(
    fullName: string,
    proposal: BaselineProposal,
  ): Promise<ProposedPullRequest | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const p = BaselineProposal.parse(proposal);
    const { data: repo } = await client.octokit.request("GET /repos/{owner}/{repo}", client.repo);
    const base = repo.default_branch;
    // An empty repo has no default branch to cut from (404, or 409 "Git Repository is empty").
    let baseSha: string;
    try {
      const { data: ref } = await client.octokit.request(
        "GET /repos/{owner}/{repo}/git/ref/heads/{branch}",
        { ...client.repo, branch: base },
      );
      baseSha = ref.object.sha;
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 404 || status === 409)
        throw new Error(`${fullName} is empty: no ${base} yet`, { cause: err });
      throw err;
    }
    const { data: baseCommit } = await client.octokit.request(
      "GET /repos/{owner}/{repo}/git/commits/{commit_sha}",
      { ...client.repo, commit_sha: baseSha },
    );
    // One tree on top of the base (inline contents become blobs), one commit, then the branch at
    // it: nothing is referenced until the branch exists, so a failure before that leaves no trace.
    const { data: tree } = await client.octokit.request("POST /repos/{owner}/{repo}/git/trees", {
      ...client.repo,
      base_tree: baseCommit.tree.sha,
      tree: p.files.map((f) => ({
        path: f.path,
        mode: "100644" as const,
        type: "blob" as const,
        content: f.content,
      })),
    });
    const { data: commit } = await client.octokit.request(
      "POST /repos/{owner}/{repo}/git/commits",
      { ...client.repo, message: p.message, tree: tree.sha, parents: [baseSha] },
    );
    // Fails (422) when the branch exists: a proposal never writes onto someone else's branch.
    await client.octokit.request("POST /repos/{owner}/{repo}/git/refs", {
      ...client.repo,
      ref: `refs/heads/${p.branch}`,
      sha: commit.sha,
    });
    try {
      const { data: pr } = await client.octokit.request("POST /repos/{owner}/{repo}/pulls", {
        ...client.repo,
        title: p.title,
        body: p.body,
        head: p.branch,
        base,
      });
      return ProposedPullRequest.parse({ number: pr.number, url: pr.html_url, branch: p.branch });
    } catch (err) {
      // No orphan branch: the one this call created goes again (best effort), then it fails.
      await client.octokit
        .request("DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}", {
          ...client.repo,
          branch: p.branch,
        })
        .catch(() => undefined);
      throw err;
    }
  }

  async appAccess(fullName: string): Promise<AppAccess | null> {
    if (!RepoName.safeParse(fullName).success) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    // With the App's own identity: the installation's accepted permissions and its settings page
    // (a permission asked for but not yet accepted is absent here).
    const res = await this.notFoundAsNull(() =>
      this.octokit.request("GET /repos/{owner}/{repo}/installation", { owner, repo }),
    );
    if (!res) return null;
    const { permissions, html_url: url } = res.data as {
      permissions?: Record<string, string | undefined>;
      html_url?: string;
    };
    return AppAccess.parse({
      workflows: permissions?.workflows === "write",
      acceptUrl:
        typeof url === "string" && url.startsWith("https://github.com/")
          ? url
          : `https://github.com/settings/installations/${res.data.id}`,
    });
  }

  async readRepoSetting(fullName: string, subpath: string): Promise<RepoSettingRead | null> {
    assertSettingSubpath(subpath);
    const client = await this.repoClient(fullName, "settings");
    if (!client) return null;
    const route = `GET /repos/{owner}/{repo}${subpath === "" ? "" : `/${subpath}`}`;
    try {
      const res = await client.octokit.request(route, client.repo);
      return { status: res.status, data: res.data ?? null };
    } catch (err) {
      const e = err as { status?: number; response?: { data?: unknown } };
      if (typeof e.status !== "number" || e.status < 400) throw err;
      return { status: e.status, data: e.response?.data ?? null };
    }
  }

  /**
   * One baseline settings write (AI-429, ADR-0173): only what `assertSettingWrite` allows. A
   * refusal (4xx) comes back as its status, so a missing administration grant reads as 403.
   */
  async writeRepoSetting(
    fullName: string,
    method: RepoSettingMethod,
    subpath: string,
    body?: unknown,
  ): Promise<RepoSettingRead | null> {
    assertSettingWrite(method, subpath, body);
    if (fullName.toLowerCase() === this.settingsWriteRefused) {
      throw new Error("settings writes never target the platform files source repo");
    }
    const client = await this.repoClient(fullName, "settings");
    if (!client) return null;
    const route = `${method} /repos/{owner}/{repo}${subpath === "" ? "" : `/${subpath}`}`;
    try {
      const params =
        body !== undefined && body !== null && typeof body === "object" && !Array.isArray(body)
          ? { ...(body as Record<string, unknown>), ...client.repo }
          : client.repo;
      const res = await client.octokit.request(route, params);
      return { status: res.status, data: res.data ?? null };
    } catch (err) {
      const e = err as { status?: number; response?: { data?: unknown } };
      if (typeof e.status !== "number" || e.status < 400) throw err;
      return { status: e.status, data: e.response?.data ?? null };
    }
  }

  /**
   * The agent token as one fixed secret (AI-565, ADR-0212): read the target's public key, seal
   * the value to it, PUT it. A 4xx comes back as `refused` (403: Secrets or Environments write
   * missing), a 404 on the environment as `no_environment`. Errors are rethrown with the status
   * and message only, never the request (which carries the sealed value).
   */
  async writeAgentToken(
    fullName: string,
    target: AgentTokenTarget,
    value: string,
  ): Promise<AgentTokenWrite | null> {
    AgentTokenTarget.parse(target);
    if (!value) throw new Error("empty token");
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const base =
      target === "repo"
        ? "/repos/{owner}/{repo}/actions/secrets"
        : "/repos/{owner}/{repo}/environments/{environment_name}/secrets";
    const params =
      target === "repo"
        ? client.repo
        : { ...client.repo, environment_name: AGENT_TOKEN_ENVIRONMENT };
    let step = "public key";
    try {
      const res = await client.octokit.request(`GET ${base}/public-key`, params);
      const { key, key_id } = res.data as { key?: unknown; key_id?: unknown };
      if (typeof key !== "string" || typeof key_id !== "string" || !key_id) {
        throw new Error("the public key answer has no key");
      }
      const encrypted_value = await sealSecret(key, value);
      step = "write";
      await client.octokit.request(`PUT ${base}/{secret_name}`, {
        ...params,
        secret_name: AGENT_TOKEN_SECRET,
        encrypted_value,
        key_id,
      });
      return { result: "written" };
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      if (typeof status === "number" && status >= 400 && status < 500) {
        if (status === 404 && target === "environment") return { result: "no_environment" };
        return { result: "refused", status };
      }
      const message = err instanceof Error ? err.message.slice(0, 200) : "unknown error";
      // No `cause`: the caught error holds the request, sealed value included.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        `agent token ${target} ${step} failed${typeof status === "number" ? ` (${status})` : ""}: ${message}`,
      );
    }
  }

  /**
   * Open high and critical dependency alerts (AI-498): one page (ADR-0028). A 403 is told apart
   * by its message: alerts turned off on the repo, else the App lacks the alerts read grant.
   */
  async listDependencyAlerts(fullName: string): Promise<DependencyAlertListing | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    try {
      const res = await client.octokit.request("GET /repos/{owner}/{repo}/dependabot/alerts", {
        ...client.repo,
        state: "open",
        severity: "high,critical",
        per_page: ALERTS_PER_PAGE,
      });
      const rows = (res.data as unknown[]).flatMap((a) => {
        const parsed = toDependencyAlert(a);
        return parsed ? [parsed] : [];
      });
      return {
        status: "ok",
        alerts: rows,
        complete: (res.data as unknown[]).length < ALERTS_PER_PAGE,
      };
    } catch (err) {
      const e = err as { status?: number; message?: string; response?: { data?: unknown } };
      if (e.status === 403 || e.status === 404) {
        const body = e.response?.data as { message?: unknown } | undefined;
        const text = `${typeof body?.message === "string" ? body.message : ""} ${e.message ?? ""}`;
        if (/disabled/i.test(text)) return { status: "alerts_off" };
        if (e.status === 403) return { status: "no_permission" };
        return null;
      }
      throw err;
    }
  }

  /**
   * Main's last image scan findings (AI-618): one artifacts page, then the newest default-branch
   * list's zip, downloaded only when its artifact changed (caps: ADR-0028, `IMAGE_SCAN_*`).
   */
  async listImageScanFindings(fullName: string): Promise<ImageScanListing | null> {
    const client = await this.repoClient(fullName);
    const repo = client && (await this.getRepo(fullName));
    if (!client || !repo) return null;
    try {
      // Other runs' artifacts of the same name (a fork PR's) could push main's off one page:
      // read on until a default-branch one shows, at most IMAGE_SCAN_PAGES pages.
      let picked: ReturnType<typeof pickImageScanArtifact> = null;
      for (let page = 1; page <= IMAGE_SCAN_PAGES && !picked; page++) {
        const res = await client.octokit.request("GET /repos/{owner}/{repo}/actions/artifacts", {
          ...client.repo,
          name: IMAGE_SCAN_ARTIFACT,
          per_page: 100,
          page,
        });
        const data = res.data as { artifacts?: unknown };
        const artifacts = Array.isArray(data.artifacts) ? (data.artifacts as unknown[]) : [];
        picked = pickImageScanArtifact(artifacts, repo.defaultBranch);
        if (artifacts.length < 100) break;
      }
      if (!picked || picked.size > IMAGE_SCAN_ZIP_MAX) return { status: "none" };
      const key = fullName.toLowerCase();
      const hit = this.imageScans.get(key);
      if (hit?.artifactId === picked.id) return structuredClone(hit.listing);
      const zip = await client.octokit.request(
        "GET /repos/{owner}/{repo}/actions/artifacts/{artifact_id}/{archive_format}",
        { ...client.repo, artifact_id: picked.id, archive_format: "zip" },
      );
      const bytes = new Uint8Array(zip.data as ArrayBuffer);
      const text =
        bytes.byteLength <= IMAGE_SCAN_ZIP_MAX
          ? readZipEntry(bytes, IMAGE_SCAN_FILE, IMAGE_SCAN_FILE_MAX)
          : null;
      const runUrl = `https://github.com/${repo.fullName}/actions/runs/${picked.runId}`;
      const listing: ImageScanListing =
        text === null ? { status: "none" } : toImageScanListing(text, runUrl, picked.createdAt);
      if (this.imageScans.size >= MAX_CACHE_ENTRIES) this.imageScans.clear();
      this.imageScans.set(key, { artifactId: picked.id, listing });
      return structuredClone(listing);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (status === 403) return { status: "no_permission" };
      if (status === 404 || status === 410) return { status: "none" };
      throw err;
    }
  }

  /** An installation client and owner/repo; null when the App isn't installed. */
  private async repoClient(
    fullName: string,
    scope: "default" | "settings" = "default",
  ): Promise<RepoClient | null> {
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    return { octokit: await this.asInstallation(installationId, scope), repo: { owner, repo } };
  }

  /**
   * The repo's installation ID. AI-574: reused for `INSTALLATION_CACHE_MS` (it was read before
   * every call); "not installed" is never kept, so a new install works at once.
   */
  private async installationFor(fullName: string): Promise<number | null> {
    if (!RepoName.safeParse(fullName).success) return null;
    const key = fullName.toLowerCase();
    const cached = this.installations.get(key);
    if (cached !== undefined) return cached;
    const [owner, repo] = fullName.split("/") as [string, string];
    const res = await this.notFoundAsNull(() =>
      this.octokit.request("GET /repos/{owner}/{repo}/installation", { owner, repo }),
    );
    if (!res) return null;
    this.installations.set(key, res.data.id, INSTALLATION_CACHE_MS);
    const granted = grantedPermissions(res.data.permissions);
    if (granted) this.grants.set(res.data.id, granted);
    return res.data.id;
  }

  /**
   * An installation client. AI-448: the default token carries what the installation was granted
   * minus `SETTINGS_PERMISSIONS`; only `scope: "settings"` (the settings reader and writer) mints
   * one with the full grant. Never the hard-coded `APP_PERMISSIONS`: a grant Andy made by hand
   * (secrets, environments) stays on the default token.
   */
  private async asInstallation(
    installationId: number,
    scope: "default" | "settings" = "default",
  ): Promise<Octokit> {
    const granted = this.grants.get(installationId);
    if (scope === "default" && !granted) {
      throw new Error(`the permissions granted to installation ${installationId} are unknown`);
    }
    const permissions =
      scope === "default" && granted
        ? Object.fromEntries(
            Object.entries(granted).filter(([name]) => !SETTINGS_PERMISSIONS.includes(name)),
          )
        : undefined;
    const { token } = (await this.octokit.auth({
      type: "installation",
      installationId,
      ...(permissions ? { permissions } : {}),
    })) as {
      token: string;
    };
    const client = new Octokit({ auth: token, request: this.request });
    client.hook.after("request", (res) => this.watchQuota(installationId, res.headers));
    // AI-917: refused here while the limit is used up; GETs asked with their ETag; counted.
    watchCalls(client, installationId, this.calls);
    return client;
  }

  /**
   * AI-574: logs GitHub's remaining quota once it drops below `LOW_QUOTA_SHARE` of the limit, at
   * most once a minute per installation and resource, so a busy hour shows before reads fail.
   */
  private watchQuota(installationId: number, headers: Record<string, unknown>): void {
    const remaining = Number(headers["x-ratelimit-remaining"]);
    const limit = Number(headers["x-ratelimit-limit"]);
    if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return;
    if (remaining >= limit * LOW_QUOTA_SHARE) return;
    const resource =
      typeof headers["x-ratelimit-resource"] === "string"
        ? headers["x-ratelimit-resource"]
        : "core";
    const key = `${installationId}:${resource}`;
    const at = this.now();
    const last = this.quotaLoggedAt.get(key);
    if (last !== undefined && at - last < QUOTA_LOG_EVERY_MS) return;
    this.quotaLoggedAt.set(key, at);
    const reset = Number(headers["x-ratelimit-reset"]);
    hostLog("WARNING", "GitHub API quota low", {
      installationId,
      resource,
      remaining,
      limit,
      resetsAt: Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : null,
    });
  }

  private async notFoundAsNull<T>(call: () => Promise<T>): Promise<T | null> {
    try {
      return await call();
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  }
}
