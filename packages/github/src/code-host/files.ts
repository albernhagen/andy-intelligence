import { createHash } from "node:crypto";
import {
  BaselineProposal,
  ChangedFile,
  ChangedPatch,
  CHANGED_PATCH_MAX,
  DocsCommit,
  FileProposal,
  PackagesProposal,
  PullRequestCommit,
  RANGE_COMMITS_MAX,
  RangeCommit,
  type CommitRange,
  ProposedPullRequest,
  type Listing,
  RELEASE_TAG_PATTERN,
  type ReleaseTagResult,
  type RepoTree,
} from "@andy/contracts";
import { PER_PAGE, type RepoClient } from "./base";
import { PullsHost } from "./pulls";

/** A branch name safe to put in a ref path: no `..`, no leading or trailing slash. */
const SAFE_BRANCH = /^(?!.*\.\.)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** GitHub's compare lists at most this many changed files (AI-1163). */
const COMPARE_FILES_MAX = 300;
const MAX_FILE_PAGES = 3;
/** GitHub lists at most 250 commits on a PR: three pages cover them. */
const MAX_COMMIT_PAGES = 3;

/**
 * A file's patch with each hunk header's line numbers left out (AI-388): merging an unrelated
 * default branch into the PR moves its hunks but leaves their lines the same.
 */
export const ownPatch = (patch: string | undefined): string =>
  (patch ?? "").replace(/^@@ [^@]* @@.*$/gm, "@@");

/** Files, trees, diffs, commits, release tags and file proposals. */
export class FilesHost extends PullsHost {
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
            ...(c.committer?.login ? { committer: c.committer.login } : {}),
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

  async listTree(fullName: string, ref: string): Promise<RepoTree | null> {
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
    const files = res.data.tree
      .filter((entry) => entry.type === "blob")
      .map(({ path, mode, sha }) => ({ path, mode, sha }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    return { paths: files.map((f) => f.path), files, truncated: res.data.truncated };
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
  private async tagCommit(client: RepoClient, tag: string): Promise<string | null> {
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
    return this.commitAndOpen(client, base, baseSha, p);
  }

  async proposePackages(
    fullName: string,
    proposal: PackagesProposal,
  ): Promise<ProposedPullRequest | null> {
    const client = await this.repoClient(fullName);
    if (!client) return null;
    const p = PackagesProposal.parse(proposal);
    const { data: repo } = await client.octokit.request("GET /repos/{owner}/{repo}", client.repo);
    const base = repo.default_branch;
    if (!(await this.headContains(fullName, base, p.baseSha))) {
      throw new Error(`the commit the packages were resolved on isn't on ${base}`);
    }
    return this.commitAndOpen(client, base, p.baseSha, p);
  }

  /** One commit with the files on `baseSha`, a new branch at it, and its PR into `base`. */
  private async commitAndOpen(
    client: RepoClient,
    base: string,
    baseSha: string,
    p: Pick<BaselineProposal, "branch" | "files" | "message" | "title" | "body">,
  ): Promise<ProposedPullRequest> {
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
}
