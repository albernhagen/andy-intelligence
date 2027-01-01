import {
  PullRequest,
  PullRequestDetails,
  OpenPullRequest,
  ProposedPullRequest,
  ScanAlertsError,
  type UpdateBranchResult,
  type Listing,
  descriptionFirstLine,
} from "@andy/contracts";
import { PER_PAGE, FULL_SHA, hostLog, TtlCache, type RepoClient } from "./base";
import { ChecksHost } from "./checks";
import { isCleanMerge } from "./clean-merge";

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

/** AI-1571: merge commits by others `appOnlyHead` checks on one PR at most; more is a refusal. */
const MAX_UPDATE_MERGES = 5;

/** AI-574: how long a compare of two commits is kept (commits never change). */
const COMPARE_CACHE_MS = 10 * 60_000;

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

/**
 * AI-1484: GitHub's merge refusal over a code scanning rule, e.g. "Repository rule violations
 * found: CodeQL has detected 2 alerts blocking this code from being merged"; null for any other
 * refusal, such as a rule still waiting for the tool's results.
 */
export function scanAlertsError(err: unknown): ScanAlertsError | null {
  const message = err instanceof Error ? err.message : "";
  const tool = /([^\n:]{1,200}) has detected \d+ alerts? blocking\b/i.exec(message)?.[1]?.trim();
  return tool ? new ScanAlertsError(tool, message) : null;
}

/** Pages of 100 open PRs `listOpenPullRequests` reads at most (AI-484, ADR-0028). */
export const OPEN_PR_PAGES = 5;

/** Whether a PR's head repo is its base repo (a fork's isn't; a deleted fork has none). */
function sameRepo(head: { full_name: string } | null | undefined, base: string): boolean {
  return head?.full_name === base;
}

/** Pull request reads, edits, merges, branch updates, closes and reverts. */
export class PullsHost extends ChecksHost {
  private readonly compares = new TtlCache<boolean>(this.now);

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
      // AI-1299: the secrets check lets a closed PR's preview run through only after this.
      closedAt: pr.state === "open" ? null : (pr.closed_at ?? null),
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
    if (body.length >= PullsHost.BODY_MAX) return "skipped";
    const next = edit(body);
    if (next === null || next.length > PullsHost.BODY_MAX) return "skipped";
    if (next === body) return "unchanged";
    await client.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...client.repo,
      pull_number: number,
      body: next,
    });
    return "written";
  }

  /** AI-1310: one read and at most one write; only an open PR the App itself opened. */
  async retitlePullRequest(fullName: string, number: number, title: string): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    const app = `${this.credentials.slug}[bot]`.toLowerCase();
    if (!res || res.data.state !== "open" || res.data.user.login.toLowerCase() !== app) {
      return false;
    }
    const next = title.slice(0, 256);
    if (res.data.title === next) return true;
    await client.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
      ...client.repo,
      pull_number: number,
      title: next,
    });
    return true;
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

  async mergePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client) throw new Error(`the App isn't installed on ${fullName}`);
    const res = await client.octokit
      .request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/merge", {
        ...client.repo,
        pull_number: number,
        sha: expectedHeadSha,
        merge_method: "squash",
      })
      .catch((err: unknown) => {
        throw scanAlertsError(err) ?? err;
      });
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
          title: pr.title.slice(0, 256),
          author: login.slice(0, 100),
          authorKind: kind,
          createdAt: new Date(pr.created_at).toISOString(),
        }),
      );
    }
    return { items, complete: data.length < 100 };
  }

  async appOnlyHead(fullName: string, number: number): Promise<string | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const res = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}/commits", {
        ...client.repo,
        pull_number: number,
        per_page: PER_PAGE,
      }),
    );
    const commits = res?.data ?? [];
    if (commits.length >= PER_PAGE) return null;
    // Only the App's own linked login counts: a commit's free-text author name could claim it.
    const app = `${this.credentials.slug}[bot]`;
    const others = commits.filter((c) => c.author?.login !== app);
    if (others.length > MAX_UPDATE_MERGES) return null;
    const own = new Set(commits.map((c) => c.sha));
    try {
      for (const c of others) {
        const parents = c.parents.map((p) => p.sha);
        if (!(await this.onlyBringsInDefault(client, fullName, c.sha, parents, own))) return null;
      }
    } catch (err) {
      // Can't tell: it counts as someone's work.
      hostLog("WARNING", "merge commit not checked", {
        repo: fullName,
        pr: number,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      return null;
    }
    return commits.at(-1)?.sha ?? null;
  }

  /**
   * AI-1571: whether `merge` is a clean merge of the default branch into the PR whose commits are
   * `own`, as GitHub's "Update branch" button makes: no one's work, whoever pressed it.
   */
  private async onlyBringsInDefault(
    client: RepoClient,
    fullName: string,
    merge: string,
    parents: string[],
    own: ReadonlySet<string>,
  ): Promise<boolean> {
    const [ours, ...alsoOurs] = parents.filter((p) => own.has(p));
    const [theirs, ...alsoTheirs] = parents.filter((p) => !own.has(p));
    if (!ours || !theirs || alsoOurs.length || alsoTheirs.length) return false;
    const repo = await this.getRepo(fullName);
    if (!repo || !(await this.headContains(fullName, repo.defaultBranch, theirs))) return false;
    return isCleanMerge(client, { merge, ours, theirs });
  }

  async closeProposal(
    fullName: string,
    number: number,
    expectedHeadSha: string,
    comment: string,
  ): Promise<boolean> {
    const client = await this.repoClient(fullName);
    if (!client) return false;
    // Only the App's own work: a fix someone pushed is never closed or deleted. Checked first, so
    // the PR is read right before the close, however long this took.
    if ((await this.appOnlyHead(fullName, number)) !== expectedHeadSha) return false;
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

  async reopenPullRequest(fullName: string, number: number, comment: string) {
    const client = await this.repoClient(fullName);
    if (!client) return "missing" as const;
    const pr = await this.notFoundAsNull(() =>
      client.octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
      }),
    );
    if (!pr) return "missing" as const;
    if (pr.data.merged) return "merged" as const;
    if (pr.data.state === "open") return "open" as const;
    try {
      await client.octokit.request("PATCH /repos/{owner}/{repo}/pulls/{pull_number}", {
        ...client.repo,
        pull_number: number,
        state: "open",
      });
    } catch (err) {
      // GitHub refuses (422) a reopen whose head branch was deleted or whose base moved away.
      if ((err as { status?: number }).status === 422) return "branch_missing" as const;
      throw err;
    }
    // Best effort: the PR is open either way.
    try {
      await client.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
        ...client.repo,
        issue_number: number,
        body: comment,
      });
    } catch (err) {
      hostLog("WARNING", "reopened PR comment failed", {
        repo: fullName,
        pr: number,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
    }
    return "reopened" as const;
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
}
