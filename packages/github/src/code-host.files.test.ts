import { describe, expect, it, vi } from "vitest";
import { fakeGitHub, host, installed, json } from "./code-host.fixtures";

describe("GitHubCodeHost", () => {
  describe("gate reads and merge", () => {
    const R = "/repos/albernhagen/andy-intelligence";

    it("GivenAThreePageFileList_WhenListed_ThenRenamesKeptAndMarkedIncomplete", async () => {
      const full = Array.from({ length: 100 }, (_, i) => ({
        filename: `f${i}`,
        previous_filename: i === 0 ? "old" : undefined,
        additions: 7,
        deletions: 2,
      }));
      const fetch = fakeGitHub({ ...installed, [`GET ${R}/pulls/5/files`]: () => json(200, full) });
      const files = await host(fetch).listChangedFiles("albernhagen/andy-intelligence", 5);
      expect(files.complete).toBe(false);
      expect(files.items[0]).toEqual({
        path: "f0",
        previousPath: "old",
        additions: 7,
        deletions: 2,
      });
      expect(files.items).toHaveLength(300);
    });

    it("GivenBotAndHumanCommits_WhenListed_ThenLoginWinsElseGitName", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5/commits`]: () =>
          json(200, [
            { sha: "a", author: null, commit: { author: { name: "x-control[bot]" } } },
            { sha: "b", author: { login: "albernhagen" }, commit: { author: { name: "Andy" } } },
          ]),
      });
      const { items } = await host(fetch).listPullRequestCommits(
        "albernhagen/andy-intelligence",
        5,
      );
      expect(items.map((c) => c.author)).toEqual(["x-control[bot]", "albernhagen"]);
    });

    it("GivenSignedAndUnsignedCommits_WhenListed_ThenOnlyASignedLinkedAuthorIsVerified", async () => {
      const signed = { verification: { verified: true } };
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5/commits`]: () =>
          json(200, [
            { sha: "a", author: { login: "x[bot]" }, commit: { author: { name: "x" }, ...signed } },
            { sha: "b", author: null, commit: { author: { name: "x[bot]" }, ...signed } },
            {
              sha: "c",
              author: { login: "x[bot]" },
              commit: { author: { name: "x" }, verification: { verified: false } },
            },
            { sha: "d", author: { login: "x[bot]" }, commit: { author: { name: "x" } } },
            {
              sha: "e",
              author: { login: "x[bot]" },
              committer: { login: "mallory" },
              commit: { author: { name: "x" } },
            },
          ]),
      });
      const { items } = await host(fetch).listPullRequestCommits(
        "albernhagen/andy-intelligence",
        5,
      );
      expect(items.map((c) => c.verified)).toEqual([true, false, false, false, false]);
      expect(items.map((c) => c.committer).slice(-2)).toEqual([undefined, "mallory"]);
    });

    it("GivenCommitsAcrossPages_WhenListed_ThenEveryPageIsReadAndComplete", async () => {
      const commit = (i: number) => ({
        sha: `s${i}`,
        author: { login: "albernhagen" },
        commit: { author: { name: "Andy" } },
      });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5/commits`]: (_init, url) =>
          json(
            200,
            url?.searchParams.get("page") === "1"
              ? Array.from({ length: 100 }, (_, i) => commit(i))
              : [commit(100)],
          ),
      });
      const commits = await host(fetch).listPullRequestCommits("albernhagen/andy-intelligence", 5);
      expect(commits.complete).toBe(true);
      expect(commits.items.map((c) => c.sha).at(-1)).toBe("s100");
      expect(commits.items).toHaveLength(101);
    });

    it("GivenAFile_WhenRead_ThenDecodedAndAnOversizedOneThrows", async () => {
      const good = fakeGitHub({
        ...installed,
        [`GET ${R}/contents/CODEOWNERS`]: () =>
          json(200, {
            type: "file",
            size: 3,
            content: Buffer.from("hi\n").toString("base64"),
          }),
      });
      expect(await host(good).readFile("albernhagen/andy-intelligence", "CODEOWNERS", "main")).toBe(
        "hi\n",
      );
      const big = fakeGitHub({
        ...installed,
        [`GET ${R}/contents/CODEOWNERS`]: () => json(200, { type: "file", size: 9e6, content: "" }),
      });
      await expect(
        host(big).readFile("albernhagen/andy-intelligence", "CODEOWNERS", "main"),
      ).rejects.toThrow(/too large/);
    });

    it("GivenAFolder_WhenListed_ThenFileNamesSortedAndAMissingOneNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/contents/docs/adr`]: () =>
          json(200, [
            { type: "file", name: "0002-b.md" },
            { type: "dir", name: "history" },
            { type: "file", name: "0001-a.md" },
          ]),
        [`GET ${R}/contents/missing`]: () => json(404, { message: "Not Found" }),
      });
      const gh = host(fetch);
      expect(await gh.listFiles("albernhagen/andy-intelligence", "docs/adr", "main")).toEqual([
        "0001-a.md",
        "0002-b.md",
      ]);
      expect(await gh.listFiles("albernhagen/andy-intelligence", "missing", "main")).toBeNull();
    });

    it("GivenATree_WhenListed_ThenFilePathsSortedAndAMissingRefNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/git/trees/main`]: () =>
          json(200, {
            truncated: true,
            tree: [
              { type: "blob", path: "src/b.ts", mode: "100755", sha: "b".repeat(40) },
              { type: "tree", path: "src", mode: "040000", sha: "c".repeat(40) },
              { type: "commit", path: "vendor/x", mode: "160000", sha: "d".repeat(40) },
              { type: "blob", path: "README.md", mode: "100644", sha: "a".repeat(40) },
            ],
          }),
        [`GET ${R}/git/trees/gone`]: () => json(404, { message: "Not Found" }),
      });
      const gh = host(fetch);
      expect(await gh.listTree("albernhagen/andy-intelligence", "main")).toEqual({
        paths: ["README.md", "src/b.ts"],
        // AI-1432: each file's mode and content id, for the platform files release check.
        files: [
          { path: "README.md", mode: "100644", sha: "a".repeat(40) },
          { path: "src/b.ts", mode: "100755", sha: "b".repeat(40) },
        ],
        truncated: true,
      });
      expect(await gh.listTree("albernhagen/andy-intelligence", "gone")).toBeNull();
    });

    const file = (patch: string | undefined, changes = 1) => ({
      filename: "a.ts",
      status: "modified",
      changes,
      ...(patch === undefined ? {} : { patch }),
    });
    const digestOf = async (files: unknown[]) =>
      host(
        fakeGitHub({ ...installed, [`GET ${R}/pulls/5/files`]: () => json(200, files) }),
      ).diffDigest("albernhagen/andy-intelligence", 5);

    it("GivenTheSameLinesAtOtherLineNumbers_WhenDigested_ThenTheDigestIsTheSame", async () => {
      const before = await digestOf([file("@@ -1,2 +1,3 @@ fn\n a\n+b")]);
      const after = await digestOf([file("@@ -40,2 +41,3 @@ other\n a\n+b")]);
      expect(before).toMatch(/^[0-9a-f]{64}$/);
      expect(after).toBe(before);
    });

    it("GivenAChangedLine_WhenDigested_ThenTheDigestDiffers", async () => {
      const before = await digestOf([file("@@ -1,2 +1,3 @@\n a\n+b")]);
      expect(await digestOf([file("@@ -1,2 +1,3 @@\n a\n+c")])).not.toBe(before);
    });

    it("GivenAFileWithNoPatch_WhenDigested_ThenNullButAPureRenameStillDigests", async () => {
      expect(await digestOf([file(undefined, 10)])).toBeNull();
      // A mode-only change (chmod +x): no patch, no changed lines.
      expect(await digestOf([{ ...file(undefined, 0), status: "changed" }])).toBeNull();
      expect(
        await digestOf([{ ...file(undefined, 0), status: "renamed", previous_filename: "b.ts" }]),
      ).toMatch(/^[0-9a-f]{64}$/);
    });

    const SHA = "a".repeat(40);
    // The fake matches decoded paths, so the ref's encoded slashes read as `/` here.
    const refPath = (branch: string) => `GET ${R}/git/ref/heads/${branch}`;

    it("GivenABranch_WhenItsTipIsRead_ThenTheShaComesBackAndAMissingOneIsNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [refPath("main")]: () => json(200, { ref: "refs/heads/main", object: { sha: SHA } }),
        [refPath("epic/AI-84")]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).branchSha("albernhagen/andy-intelligence", "main")).toBe(SHA);
      expect(await host(fetch).branchSha("albernhagen/andy-intelligence", "epic/AI-84")).toBeNull();
    });

    it("GivenAnUnsafeBranchName_WhenItsTipIsRead_ThenItThrowsWithoutCallingGitHub", async () => {
      const fetch = fakeGitHub(installed);
      await expect(
        host(fetch).branchSha("albernhagen/andy-intelligence", "../main"),
      ).rejects.toThrow(/unexpected branch/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("GivenAReleaseTag_WhenCreated_ThenATagRefAtTheShaAndExistsWhenThere", async () => {
      const post = vi.fn((_init?: RequestInit) => json(201, { ref: "refs/tags/v1.3.0" }));
      const fetch = fakeGitHub({ ...installed, [`POST ${R}/git/refs`]: post });
      expect(
        await host(fetch).createReleaseTag("albernhagen/andy-intelligence", "v1.3.0", SHA),
      ).toEqual({ result: "created", sha: SHA });
      expect(JSON.parse(String(post.mock.calls[0]![0]!.body))).toEqual({
        ref: "refs/tags/v1.3.0",
        sha: SHA,
      });
      const old = "f".repeat(40);
      const taken = {
        [`POST ${R}/git/refs`]: () => json(422, { message: "Reference already exists" }),
      };
      const lightweight = fakeGitHub({
        ...installed,
        ...taken,
        [`GET ${R}/git/ref/tags/v1.3.0`]: () => json(200, { object: { type: "commit", sha: old } }),
      });
      expect(
        await host(lightweight).createReleaseTag("albernhagen/andy-intelligence", "v1.3.0", SHA),
      ).toEqual({ result: "exists", sha: old });
      const annotated = fakeGitHub({
        ...installed,
        ...taken,
        [`GET ${R}/git/ref/tags/v1.3.0`]: () =>
          json(200, { object: { type: "tag", sha: "1".repeat(40) } }),
        [`GET ${R}/git/tags/${"1".repeat(40)}`]: () =>
          json(200, { object: { type: "commit", sha: old } }),
      });
      expect(
        await host(annotated).createReleaseTag("albernhagen/andy-intelligence", "v1.3.0", SHA),
      ).toEqual({ result: "exists", sha: old });
      const nested = fakeGitHub({
        ...installed,
        ...taken,
        [`GET ${R}/git/ref/tags/v1.3.0`]: () =>
          json(200, { object: { type: "tag", sha: "1".repeat(40) } }),
        [`GET ${R}/git/tags/${"1".repeat(40)}`]: () =>
          json(200, { object: { type: "tag", sha: "2".repeat(40) } }),
      });
      expect(
        await host(nested).createReleaseTag("albernhagen/andy-intelligence", "v1.3.0", SHA),
      ).toEqual({ result: "exists", sha: null });
      const refused = fakeGitHub({
        ...installed,
        [`POST ${R}/git/refs`]: () => json(422, { message: "Repository rule violations found" }),
      });
      await expect(
        host(refused).createReleaseTag("albernhagen/andy-intelligence", "v1.3.0", SHA),
      ).rejects.toThrow(/rule violations/);
    });

    it.each(["main", "v1.3", "v1.3.0-rc1", "refs/tags/v1.3.0", "1.3.0"])(
      "GivenTheTag%s_WhenCreated_ThenRefusedWithoutCallingGitHub",
      async (tag) => {
        const fetch = fakeGitHub(installed);
        await expect(
          host(fetch).createReleaseTag("albernhagen/andy-intelligence", tag, SHA),
        ).rejects.toThrow(/only vX.Y.Z/);
        await expect(
          host(fetch).createReleaseTag("albernhagen/andy-intelligence", "v1.3.0", "HEAD"),
        ).rejects.toThrow(/unexpected commit sha/);
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    const A = "a".repeat(40);
    const B = "b".repeat(40);

    it("GivenTwoCommits_WhenTheRangeIsListed_ThenOldestFirstWithFirstLineTitlesAndTheStatus", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/${A}...${B}`]: () =>
          json(200, {
            status: "ahead",
            total_commits: 2,
            commits: [
              { sha: "1".repeat(40), commit: { message: "First (#7)\n\nbody" } },
              { sha: "2".repeat(40), commit: { message: `${"x".repeat(300)} (#8)` } },
            ],
          }),
      });
      const range = await host(fetch).listCommitsBetween("albernhagen/andy-intelligence", A, B);
      expect(range?.status).toBe("ahead");
      expect(range?.commits.complete).toBe(true);
      expect(range?.commits.items.map((c) => [c.sha[0], c.title.length])).toEqual([
        ["1", "First (#7)".length],
        ["2", 256],
      ]);
      const url = fetch.mock.calls.map(([u]) => String(u)).find((u) => u.includes("/compare/"));
      expect(url).toContain("per_page=100");
    });

    it("GivenMoreCommitsThanTheCap_WhenTheRangeIsListed_ThenIncomplete", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/${A}...${B}`]: () =>
          json(200, {
            status: "ahead",
            total_commits: 101,
            commits: [{ sha: "1".repeat(40), commit: { message: "One" } }],
          }),
      });
      const range = await host(fetch).listCommitsBetween("albernhagen/andy-intelligence", A, B);
      expect(range?.commits.complete).toBe(false);
    });

    it("GivenChangedFiles_WhenTheRangeIsListed_ThenTheirPathsAndOldPathsAreListed", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/${A}...${B}`]: () =>
          json(200, {
            status: "ahead",
            total_commits: 1,
            commits: [{ sha: "1".repeat(40), commit: { message: "One" } }],
            files: [
              { filename: "AGENTS.md" },
              { filename: "docs/new.md", previous_filename: "docs/old.md" },
            ],
          }),
      });
      const range = await host(fetch).listCommitsBetween("albernhagen/andy-intelligence", A, B);
      expect(range?.files).toEqual({
        items: ["AGENTS.md", "docs/new.md", "docs/old.md"],
        complete: true,
      });
    });

    it("GivenNoFileList_WhenTheRangeIsListed_ThenTheFilesAreIncomplete", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/${A}...${B}`]: () =>
          json(200, { status: "ahead", total_commits: 0, commits: [] }),
      });
      const range = await host(fetch).listCommitsBetween("albernhagen/andy-intelligence", A, B);
      expect(range?.files?.complete).toBe(false);
    });

    it("GivenAnUnknownCommit_WhenTheRangeIsListed_ThenNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/${A}...${B}`]: () => json(404, { message: "Not Found" }),
      });
      expect(
        await host(fetch).listCommitsBetween("albernhagen/andy-intelligence", A, B),
      ).toBeNull();
    });
  });

  describe("proposeFile", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const proposal = {
      branch: "brief/ai-20261112080000",
      path: "docs/product/brief.md",
      content: "# Project brief\n",
      message: "Project brief",
      title: "AI: Project brief",
      body: "Rendered from the onboarding answers.",
    };
    const routes = (existing: boolean, put: (init?: RequestInit) => Response) => ({
      ...installed,
      [`GET ${R}/git/ref/heads/main`]: () => json(200, { object: { sha: "basesha" } }),
      [`POST ${R}/git/refs`]: (init?: RequestInit) =>
        json(201, { ref: JSON.parse(String(init?.body)).ref }),
      [`GET ${R}/contents/docs/product/brief.md`]: () =>
        existing ? json(200, { type: "file", sha: "blobsha", size: 3 }) : json(404, {}),
      [`PUT ${R}/contents/docs/product/brief.md`]: put,
      [`POST ${R}/pulls`]: () =>
        json(201, {
          number: 7,
          html_url: "https://github.com/albernhagen/andy-intelligence/pull/7",
        }),
    });

    it("GivenANewFile_WhenProposed_ThenABranchFromTheDefaultHeadCommitsItAndAPrOpens", async () => {
      const put = vi.fn((_init?: RequestInit) => json(201, {}));
      const fetch = fakeGitHub(routes(false, put));
      expect(await host(fetch).proposeFile("albernhagen/andy-intelligence", proposal)).toEqual({
        number: 7,
        url: "https://github.com/albernhagen/andy-intelligence/pull/7",
        branch: proposal.branch,
      });
      const body = JSON.parse(String(put.mock.calls[0]![0]!.body));
      expect(body).toMatchObject({ branch: proposal.branch, message: "Project brief" });
      expect(body.sha).toBeUndefined();
      expect(Buffer.from(body.content, "base64").toString("utf8")).toBe(proposal.content);
    });

    it("GivenAnExistingFile_WhenProposed_ThenItIsReplacedByItsBlobSha", async () => {
      const put = vi.fn((_init?: RequestInit) => json(200, {}));
      await host(fakeGitHub(routes(true, put))).proposeFile(
        "albernhagen/andy-intelligence",
        proposal,
      );
      expect(JSON.parse(String(put.mock.calls[0]![0]!.body)).sha).toBe("blobsha");
    });

    it("GivenTheBranchExists_WhenProposed_ThenItThrowsAndNothingIsCommitted", async () => {
      const put = vi.fn((_init?: RequestInit) => json(201, {}));
      const fetch = fakeGitHub({
        ...routes(false, put),
        [`POST ${R}/git/refs`]: () => json(422, { message: "Reference already exists" }),
      });
      await expect(
        host(fetch).proposeFile("albernhagen/andy-intelligence", proposal),
      ).rejects.toThrow(/already exists/);
      expect(put).not.toHaveBeenCalled();
    });

    it("GivenTheCommitFails_WhenProposed_ThenTheNewBranchIsDeletedAndItThrows", async () => {
      const del = vi.fn((_init?: RequestInit) => new Response(null, { status: 204 }));
      const fetch = fakeGitHub({
        ...routes(false, () => json(500, { message: "boom" })),
        [`DELETE ${R}/git/refs/heads/${proposal.branch}`]: del,
      });
      await expect(
        host(fetch).proposeFile("albernhagen/andy-intelligence", proposal),
      ).rejects.toThrow(/boom/);
      expect(del).toHaveBeenCalledOnce();
    });

    it("GivenTheAppIsNotInstalled_WhenProposed_ThenNull", async () => {
      const fetch = fakeGitHub({
        "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).proposeFile("albernhagen/other", proposal)).toBeNull();
    });

    describe("extra files (AI-412)", () => {
      const extra = { path: "docs/product/research.md", content: "# Research\n" };
      const withExtra = { ...proposal, extraFiles: [extra] };

      it("GivenANewAndAnExistingExtraFile_WhenProposed_ThenEachIsCommittedOnTheBranchBeforeThePr", async () => {
        const put = vi.fn((_init?: RequestInit) => json(201, {}));
        const putExtra = vi.fn((_init?: RequestInit) => json(200, {}));
        const fetch = fakeGitHub({
          ...routes(false, put),
          [`GET ${R}/contents/docs/product/research.md`]: () =>
            json(200, { type: "file", sha: "researchsha", size: 3 }),
          [`PUT ${R}/contents/docs/product/research.md`]: putExtra,
        });
        expect(
          await host(fetch).proposeFile("albernhagen/andy-intelligence", withExtra),
        ).toMatchObject({ number: 7 });
        const body = JSON.parse(String(putExtra.mock.calls[0]![0]!.body));
        expect(body).toMatchObject({ branch: proposal.branch, sha: "researchsha" });
        expect(Buffer.from(body.content, "base64").toString("utf8")).toBe(extra.content);
        expect(put).toHaveBeenCalledOnce();
      });

      it("GivenAnExtraFileCommitFails_WhenProposed_ThenTheBranchIsDeletedAndNoPrOpens", async () => {
        const del = vi.fn((_init?: RequestInit) => new Response(null, { status: 204 }));
        const pulls = vi.fn(() => json(201, { number: 7, html_url: "x" }));
        const fetch = fakeGitHub({
          ...routes(false, () => json(201, {})),
          [`GET ${R}/contents/docs/product/research.md`]: () => json(404, {}),
          [`PUT ${R}/contents/docs/product/research.md`]: () => json(409, { message: "conflict" }),
          [`DELETE ${R}/git/refs/heads/${proposal.branch}`]: del,
          [`POST ${R}/pulls`]: pulls,
        });
        await expect(
          host(fetch).proposeFile("albernhagen/andy-intelligence", withExtra),
        ).rejects.toThrow(/conflict/);
        expect(del).toHaveBeenCalledOnce();
        expect(pulls).not.toHaveBeenCalled();
      });

      it("GivenAnExtraFileUnderGithub_WhenProposed_ThenRefusedBeforeAnyCall", async () => {
        const fetch = fakeGitHub(routes(false, () => json(201, {})));
        await expect(
          host(fetch).proposeFile("albernhagen/andy-intelligence", {
            ...proposal,
            extraFiles: [{ path: ".github/workflows/x.yml", content: "x" }],
          }),
        ).rejects.toThrow();
      });
    });
  });
  describe("proposeFiles", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const proposal = {
      branch: "baseline/abc1234",
      files: [
        { path: "lefthook.yml", content: "pre-commit: {}\n" },
        { path: ".andy/baseline.json", content: "{}\n" },
      ],
      message: "Project baseline main (abc1234)",
      title: "Project baseline main (abc1234)",
      body: "Report",
    };
    const routes = (overrides: Record<string, (init?: RequestInit) => Response> = {}) => ({
      ...installed,
      [`GET ${R}/git/ref/heads/main`]: () => json(200, { object: { sha: "basesha" } }),
      [`GET ${R}/git/commits/basesha`]: () => json(200, { tree: { sha: "basetree" } }),
      [`POST ${R}/git/trees`]: () => json(201, { sha: "newtree" }),
      [`POST ${R}/git/commits`]: () => json(201, { sha: "newcommit" }),
      [`POST ${R}/git/refs`]: () => json(201, {}),
      [`POST ${R}/pulls`]: () =>
        json(201, {
          number: 9,
          html_url: "https://github.com/albernhagen/andy-intelligence/pull/9",
        }),
      ...overrides,
    });

    it("GivenAnInstalledRepo_WhenProposed_ThenOneCommitOnANewBranchFromTheDefaultHeadAndAPrOpens", async () => {
      const tree = vi.fn((_init?: RequestInit) => json(201, { sha: "newtree" }));
      const commit = vi.fn((_init?: RequestInit) => json(201, { sha: "newcommit" }));
      const ref = vi.fn((_init?: RequestInit) => json(201, {}));
      const fetch = fakeGitHub(
        routes({
          [`POST ${R}/git/trees`]: tree,
          [`POST ${R}/git/commits`]: commit,
          [`POST ${R}/git/refs`]: ref,
        }),
      );
      expect(await host(fetch).proposeFiles("albernhagen/andy-intelligence", proposal)).toEqual({
        number: 9,
        url: "https://github.com/albernhagen/andy-intelligence/pull/9",
        branch: "baseline/abc1234",
      });
      const treeBody = JSON.parse(String(tree.mock.calls[0]![0]!.body));
      expect(treeBody.base_tree).toBe("basetree");
      expect(treeBody.tree).toEqual([
        { path: "lefthook.yml", mode: "100644", type: "blob", content: "pre-commit: {}\n" },
        { path: ".andy/baseline.json", mode: "100644", type: "blob", content: "{}\n" },
      ]);
      expect(JSON.parse(String(commit.mock.calls[0]![0]!.body))).toMatchObject({
        tree: "newtree",
        parents: ["basesha"],
      });
      expect(JSON.parse(String(ref.mock.calls[0]![0]!.body))).toEqual({
        ref: "refs/heads/baseline/abc1234",
        sha: "newcommit",
      });
    });

    it("GivenAnEmptyRepo_WhenProposed_ThenItThrowsBeforeWriting", async () => {
      const tree = vi.fn((_init?: RequestInit) => json(201, { sha: "newtree" }));
      const fetch = fakeGitHub(
        routes({
          [`GET ${R}/git/ref/heads/main`]: () => json(409, { message: "Git Repository is empty." }),
          [`POST ${R}/git/trees`]: tree,
        }),
      );
      await expect(
        host(fetch).proposeFiles("albernhagen/andy-intelligence", proposal),
      ).rejects.toThrow(/is empty/);
      expect(tree).not.toHaveBeenCalled();
    });

    it("GivenTheBranchExists_WhenProposed_ThenItThrowsAndNoPrOpens", async () => {
      const pulls = vi.fn((_init?: RequestInit) => json(201, {}));
      const fetch = fakeGitHub(
        routes({
          [`POST ${R}/git/refs`]: () => json(422, { message: "Reference already exists" }),
          [`POST ${R}/pulls`]: pulls,
        }),
      );
      await expect(
        host(fetch).proposeFiles("albernhagen/andy-intelligence", proposal),
      ).rejects.toThrow(/already exists/);
      expect(pulls).not.toHaveBeenCalled();
    });

    it("GivenThePrFails_WhenProposed_ThenTheNewBranchIsDeletedAndItThrows", async () => {
      const del = vi.fn((_init?: RequestInit) => new Response(null, { status: 204 }));
      const fetch = fakeGitHub(
        routes({
          [`POST ${R}/pulls`]: () => json(500, { message: "boom" }),
          [`DELETE ${R}/git/refs/heads/baseline/abc1234`]: del,
        }),
      );
      await expect(
        host(fetch).proposeFiles("albernhagen/andy-intelligence", proposal),
      ).rejects.toThrow(/boom/);
      expect(del).toHaveBeenCalledOnce();
    });

    it("GivenANestedWorkflowPath_WhenProposed_ThenItThrowsWithoutCallingGitHub", async () => {
      // ADR-0202: only top-level workflow files and `.claude/settings.json` may be written.
      const fetch = fakeGitHub(routes());
      await expect(
        host(fetch).proposeFiles("albernhagen/andy-intelligence", {
          ...proposal,
          files: [{ path: ".github/workflows/sub/ci.yml", content: "x" }],
        }),
      ).rejects.toThrow();
      expect(fetch.mock.calls.some(([u]) => String(u).includes("/git/"))).toBe(false);
    });
  });
});
