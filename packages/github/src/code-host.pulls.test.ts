import { describe, expect, it, vi } from "vitest";
import { CHANGED_PATCH_MAX, ScanAlertsError } from "@andy/contracts";
import { MAX_MERGEABLE_READS, conflictsOf } from "./code-host";
import { fakeGitHub, host, installed, json } from "./code-host.fixtures";

describe("GitHubCodeHost", () => {
  describe("gate reads and merge", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const SHA = "a".repeat(40);

    it("GivenAnOpenPr_WhenRead_ThenItMapsToTheDomainShape", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5`]: () =>
          json(200, {
            number: 5,
            state: "open",
            merged: false,
            draft: false,
            title: "AI-1: x",
            body: "first\nsecond",
            head: { ref: "agent/AI-1/r", sha: "abc", repo: { full_name: "a/b" } },
            base: { ref: "main", repo: { full_name: "a/b", default_branch: "main" } },
            html_url: "https://github.com/a/b/pull/5",
          }),
      });
      expect(await host(fetch).getPullRequest("albernhagen/andy-intelligence", 5)).toMatchObject({
        state: "open",
        bodyFirstLine: "first",
        fromFork: false,
        intoDefaultBranch: true,
        headSha: "abc",
        size: null,
        closedAt: null,
      });
    });

    it("GivenAClosedPr_WhenRead_ThenItCarriesWhenItClosed", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5`]: () =>
          json(200, {
            number: 5,
            state: "closed",
            merged: false,
            draft: false,
            title: "AI-1: x",
            body: null,
            head: { ref: "b", sha: "abc", repo: { full_name: "a/b" } },
            base: { ref: "main", repo: { full_name: "a/b", default_branch: "main" } },
            html_url: "https://github.com/a/b/pull/5",
            closed_at: "2026-12-28T10:00:00Z",
          }),
      });
      expect((await host(fetch).getPullRequest("albernhagen/andy-intelligence", 5))?.closedAt).toBe(
        "2026-12-28T10:00:00Z",
      );
    });

    it("GivenAMergedPr_WhenRead_ThenItCarriesTheMergeCommit", async () => {
      const merge = "e".repeat(40);
      const pr = (merged: boolean) => ({
        number: 5,
        state: "closed",
        merged,
        draft: false,
        title: "AI-1: x",
        body: null,
        head: { ref: "b", sha: "abc", repo: { full_name: "a/b" } },
        base: { ref: "main", repo: { full_name: "a/b", default_branch: "main" } },
        html_url: "https://github.com/a/b/pull/5",
        merge_commit_sha: merge,
      });
      const merged = fakeGitHub({ ...installed, [`GET ${R}/pulls/5`]: () => json(200, pr(true)) });
      expect(await host(merged).getPullRequest("albernhagen/andy-intelligence", 5)).toMatchObject({
        state: "merged",
        mergeSha: merge,
      });
      // A closed, unmerged PR's test-merge commit is never a merge commit.
      const closed = fakeGitHub({ ...installed, [`GET ${R}/pulls/5`]: () => json(200, pr(false)) });
      expect(
        (await host(closed).getPullRequest("albernhagen/andy-intelligence", 5))?.mergeSha,
      ).toBeUndefined();
    });

    it("GivenMergeableStateUnknownThenDirty_WhenRead_ThenItIsReadAgainAndConflicts", async () => {
      const states = ["unknown", "dirty"];
      let reads = 0;
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5`]: () =>
          json(200, {
            number: 5,
            state: "open",
            merged: false,
            draft: false,
            title: "AI-1: x",
            body: null,
            head: { ref: "b", sha: "abc", repo: { full_name: "a/b" } },
            base: { ref: "main", repo: { full_name: "a/b", default_branch: "main" } },
            html_url: "https://github.com/a/b/pull/5",
            mergeable_state: states[Math.min(reads++, states.length - 1)],
          }),
      });
      const h = host(fetch);
      h.mergeableRetryMs = 0;
      expect((await h.getPullRequest("albernhagen/andy-intelligence", 5))?.conflicts).toBe(true);
      expect(reads).toBe(2);
    });

    it("GivenMergeableStateStaysUnknown_WhenRead_ThenItStopsAtTheCapWithNull", async () => {
      let reads = 0;
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5`]: () => {
          reads++;
          return json(200, {
            number: 5,
            state: "open",
            merged: false,
            draft: false,
            title: "AI-1: x",
            body: null,
            head: { ref: "b", sha: "abc", repo: { full_name: "a/b" } },
            base: { ref: "main", repo: { full_name: "a/b", default_branch: "main" } },
            html_url: "https://github.com/a/b/pull/5",
            mergeable_state: "unknown",
          });
        },
      });
      const h = host(fetch);
      h.mergeableRetryMs = 0;
      expect((await h.getPullRequest("albernhagen/andy-intelligence", 5))?.conflicts).toBeNull();
      expect(reads).toBe(MAX_MERGEABLE_READS);
    });

    it("GivenAPrWithItsDiffSize_WhenRead_ThenFilesAndLinesAreMapped", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/5`]: () =>
          json(200, {
            number: 5,
            state: "open",
            merged: false,
            draft: false,
            title: "AI-1: x",
            body: null,
            head: { ref: "b", sha: "abc", repo: { full_name: "a/b" } },
            base: { ref: "main", repo: { full_name: "a/b", default_branch: "main" } },
            html_url: "https://github.com/a/b/pull/5",
            changed_files: 3,
            additions: 120,
            deletions: 4,
          }),
      });
      expect((await host(fetch).getPullRequest("albernhagen/andy-intelligence", 5))?.size).toEqual({
        files: 3,
        additions: 120,
        deletions: 4,
      });
    });

    it("GivenAMergedPr_WhenDetailsRead_ThenBodyMergerAndTimeAreMapped", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/6`]: () =>
          json(200, {
            body: `What changed: x\n${"y".repeat(30_000)}`,
            merged_by: { login: "albernhagen" },
            merged_at: "2026-11-20T10:00:00Z",
          }),
      });
      const details = await host(fetch).getPullRequestDetails("albernhagen/andy-intelligence", 6);
      expect(details).toMatchObject({ mergedBy: "albernhagen", mergedAt: "2026-11-20T10:00:00Z" });
      expect(details?.body).toHaveLength(20_000);
      expect(details?.body.startsWith("What changed: x")).toBe(true);
    });

    it("GivenAnEdit_WhenTheBodyChanges_ThenOneReadAndOneWriteElseNoWrite", async () => {
      // AI-665: the summary card's read-modify-write.
      let written: string | null = null;
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/6`]: () => json(200, { body: "Ticket: AI-1" }),
        [`PATCH ${R}/pulls/6`]: (init) => {
          written = (JSON.parse(init?.body as string) as { body: string }).body;
          return json(200, {});
        },
      });
      const gh = host(fetch);
      expect(await gh.editPullRequestBody("albernhagen/andy-intelligence", 6, (b) => `${b}!`)).toBe(
        "written",
      );
      expect(written).toBe("Ticket: AI-1!");
      written = null;
      expect(await gh.editPullRequestBody("albernhagen/andy-intelligence", 6, (b) => b)).toBe(
        "unchanged",
      );
      expect(await gh.editPullRequestBody("albernhagen/andy-intelligence", 6, () => null)).toBe(
        "skipped",
      );
      expect(written).toBeNull();
    });

    it("GivenABodyAtGitHubsCap_WhenEdited_ThenLeftAlone", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/6`]: () => json(200, { body: "x".repeat(65_536) }),
      });
      const edit = vi.fn((b: string) => `${b}!`);
      expect(await host(fetch).editPullRequestBody("albernhagen/andy-intelligence", 6, edit)).toBe(
        "skipped",
      );
      expect(edit).not.toHaveBeenCalled();
    });

    describe("retitlePullRequest (AI-1310)", () => {
      function titleHost(pr: { state: string; title: string; login: string } | null) {
        const written: string[] = [];
        const fetch = fakeGitHub({
          ...installed,
          [`GET ${R}/pulls/6`]: () =>
            pr
              ? json(200, { state: pr.state, title: pr.title, user: { login: pr.login } })
              : json(404, { message: "Not Found" }),
          [`PATCH ${R}/pulls/6`]: (init) => {
            written.push((JSON.parse(init?.body as string) as { title: string }).title);
            return json(200, {});
          },
        });
        return { gh: host(fetch), written };
      }
      const REPO = "albernhagen/andy-intelligence";

      it("GivenAnOpenAppPr_WhenRetitled_ThenOneWriteUnlessItIsAlreadySo", async () => {
        const app = { state: "open", title: "Security: review", login: "andy-intelligence[bot]" };
        const { gh, written } = titleHost(app);
        expect(await gh.retitlePullRequest(REPO, 6, "AI-1: Security: review")).toBe(true);
        expect(written).toEqual(["AI-1: Security: review"]);
        expect(await gh.retitlePullRequest(REPO, 6, "Security: review")).toBe(true);
        expect(written).toHaveLength(1);
      });

      it.each([
        { state: "closed", title: "x", login: "andy-intelligence[bot]" },
        { state: "open", title: "x", login: "albernhagen" },
        null,
      ])("GivenPr%o_WhenRetitled_ThenNothingIsWritten", async (pr) => {
        const { gh, written } = titleHost(pr);
        expect(await gh.retitlePullRequest(REPO, 6, "AI-1: x")).toBe(false);
        expect(written).toEqual([]);
      });
    });

    describe("setPullRequestDraft (AI-881)", () => {
      /** A PR in `state`/`draft`; records each GraphQL call's query and node ID. */
      function draftHost(pr: { state: string; draft: boolean } | null) {
        const sent: { query: string; id: unknown }[] = [];
        const fetch = fakeGitHub({
          ...installed,
          [`GET ${R}/pulls/6`]: () =>
            pr ? json(200, { ...pr, node_id: "PR_node6" }) : json(404, { message: "Not Found" }),
          "POST /graphql": (init) => {
            const body = JSON.parse(init?.body as string) as {
              query: string;
              variables: { id: unknown };
            };
            sent.push({ query: body.query, id: body.variables.id });
            return json(200, { data: {} });
          },
        });
        return { gh: host(fetch), sent };
      }
      const REPO = "albernhagen/andy-intelligence";

      it("GivenAnOpenReadyPr_WhenSetToDraft_ThenItSendsTheDraftMutationWithItsNodeId", async () => {
        const { gh, sent } = draftHost({ state: "open", draft: false });
        expect(await gh.setPullRequestDraft(REPO, 6, true)).toBe("written");
        expect(sent).toHaveLength(1);
        expect(sent[0]?.query).toContain("convertPullRequestToDraft");
        expect(sent[0]?.query).not.toContain("markPullRequestReadyForReview");
        expect(sent[0]?.id).toBe("PR_node6");
      });

      it("GivenAnOpenDraftPr_WhenSetReady_ThenItSendsTheReadyMutationWithItsNodeId", async () => {
        const { gh, sent } = draftHost({ state: "open", draft: true });
        expect(await gh.setPullRequestDraft(REPO, 6, false)).toBe("written");
        expect(sent).toHaveLength(1);
        expect(sent[0]?.query).toContain("markPullRequestReadyForReview");
        expect(sent[0]?.query).not.toContain("convertPullRequestToDraft");
        expect(sent[0]?.id).toBe("PR_node6");
      });

      it("GivenAPrAlreadyInThatState_ThenUnchangedAndNoMutation", async () => {
        const draft = draftHost({ state: "open", draft: true });
        expect(await draft.gh.setPullRequestDraft(REPO, 6, true)).toBe("unchanged");
        const ready = draftHost({ state: "open", draft: false });
        expect(await ready.gh.setPullRequestDraft(REPO, 6, false)).toBe("unchanged");
        expect([...draft.sent, ...ready.sent]).toHaveLength(0);
      });

      it("GivenAClosedOrUnknownPr_ThenMissingAndNoMutation", async () => {
        const closed = draftHost({ state: "closed", draft: false });
        expect(await closed.gh.setPullRequestDraft(REPO, 6, true)).toBe("missing");
        const gone = draftHost(null);
        expect(await gone.gh.setPullRequestDraft(REPO, 6, true)).toBe("missing");
        expect([...closed.sent, ...gone.sent]).toHaveLength(0);
      });
    });

    describe("revertPullRequest (AI-947)", () => {
      const REPO = "albernhagen/andy-intelligence";

      it("GivenAMergedPr_WhenReverted_ThenItSendsTheRevertMutationAndReturnsTheNewPr", async () => {
        const sent: { query: string; variables: Record<string, unknown> }[] = [];
        const fetch = fakeGitHub({
          ...installed,
          [`GET ${R}/pulls/6`]: () => json(200, { state: "closed", node_id: "PR_node6" }),
          "POST /graphql": (init) => {
            sent.push(JSON.parse(init?.body as string) as (typeof sent)[number]);
            return json(200, {
              data: {
                revertPullRequest: {
                  revertPullRequest: {
                    number: 9,
                    url: "https://github.com/albernhagen/andy-intelligence/pull/9",
                    headRefName: "revert-6-main",
                  },
                },
              },
            });
          },
        });
        const opened = await host(fetch).revertPullRequest(REPO, 6, { title: "T", body: "B" });
        expect(opened).toEqual({
          number: 9,
          url: "https://github.com/albernhagen/andy-intelligence/pull/9",
          branch: "revert-6-main",
        });
        expect(sent[0]?.query).toContain("revertPullRequest");
        expect(sent[0]?.variables).toEqual({ id: "PR_node6", title: "T", body: "B" });
      });

      it("GivenAnUnknownPr_ThenNullAndNoMutation", async () => {
        const graphql = vi.fn(() => json(200, { data: {} }));
        const fetch = fakeGitHub({
          ...installed,
          [`GET ${R}/pulls/6`]: () => json(404, { message: "Not Found" }),
          "POST /graphql": graphql,
        });
        expect(await host(fetch).revertPullRequest(REPO, 6, { title: "T", body: "B" })).toBeNull();
        expect(graphql).not.toHaveBeenCalled();
      });
    });

    it("GivenAMerge_WhenCalled_ThenItSquashesPinnedToTheHeadSha", async () => {
      const put = vi.fn((_init?: RequestInit) => json(200, { merged: true, sha: SHA }));
      const fetch = fakeGitHub({ ...installed, [`PUT ${R}/pulls/5/merge`]: put });
      expect(await host(fetch).mergePullRequest("albernhagen/andy-intelligence", 5, "abc")).toBe(
        SHA,
      );
      expect(JSON.parse(String(put.mock.calls[0]![0]!.body))).toMatchObject({
        merge_method: "squash",
        sha: "abc",
      });
    });

    it("GivenTheHostRefuses_WhenMerging_ThenItThrows", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`PUT ${R}/pulls/5/merge`]: () => json(405, { message: "not mergeable" }),
      });
      await expect(
        host(fetch).mergePullRequest("albernhagen/andy-intelligence", 5, "abc"),
      ).rejects.toThrow(/not mergeable/);
    });

    it("GivenARefusalOverCodeScanningAlerts_WhenMerging_ThenItThrowsAScanAlertsErrorNamingTheTool", async () => {
      const refuse = (message: string) =>
        host(
          fakeGitHub({
            ...installed,
            [`PUT ${R}/pulls/5/merge`]: () => json(405, { message }),
          }),
        ).mergePullRequest("albernhagen/andy-intelligence", 5, "abc");
      const alerts = "CodeQL has detected 2 alerts blocking this code from being merged";
      for (const message of [alerts, `Repository rule violations found\n\n${alerts}\n\n`]) {
        const err: unknown = await refuse(message).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ScanAlertsError);
        expect(err).toMatchObject({ tool: "CodeQL" });
      }
      // Results still to come are no alerts: refused as before.
      const waiting = "Code scanning is waiting for results from CodeQL for the commit abc";
      expect(await refuse(waiting).catch((e: unknown) => e)).not.toBeInstanceOf(ScanAlertsError);
    });

    it.each([
      ["ahead", true],
      ["identical", true],
      ["behind", false],
      ["diverged", false],
    ])(
      "GivenACompareStatus%s_WhenAskedIfTheHeadContainsMain_ThenItAnswers%s",
      async (status, expected) => {
        const fetch = fakeGitHub({
          ...installed,
          [`GET ${R}/compare/main...abc`]: () => json(200, { status }),
        });
        const contains = await host(fetch).headContains(
          "albernhagen/andy-intelligence",
          "abc",
          "main",
        );
        expect(contains).toBe(expected);
      },
    );

    it("GivenACleanUpdate_WhenTheBranchIsUpdated_ThenItIsPinnedToTheHeadAndUpdated", async () => {
      const put = vi.fn((_init?: RequestInit) =>
        json(202, { message: "Updating pull request branch." }),
      );
      const fetch = fakeGitHub({ ...installed, [`PUT ${R}/pulls/5/update-branch`]: put });
      expect(await host(fetch).updateBranch("albernhagen/andy-intelligence", 5, "abc")).toBe(
        "updated",
      );
      expect(JSON.parse(String(put.mock.calls[0]![0]!.body))).toMatchObject({
        expected_head_sha: "abc",
      });
    });

    it.each([
      ["expected head sha didn't match current head ref.", "head_moved"],
      ["merge conflict between base and head", "conflict"],
    ])("GivenA422Saying%s_WhenTheBranchIsUpdated_ThenItAnswers%s", async (message, expected) => {
      const fetch = fakeGitHub({
        ...installed,
        [`PUT ${R}/pulls/5/update-branch`]: () => json(422, { message }),
      });
      expect(await host(fetch).updateBranch("albernhagen/andy-intelligence", 5, "abc")).toBe(
        expected,
      );
    });

    it("GivenAnotherRefusal_WhenTheBranchIsUpdated_ThenItThrows", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`PUT ${R}/pulls/5/update-branch`]: () => json(403, { message: "forbidden" }),
      });
      await expect(
        host(fetch).updateBranch("albernhagen/andy-intelligence", 5, "abc"),
      ).rejects.toThrow(/forbidden/);
    });

    it("GivenAnUnknownRef_WhenAskedIfTheHeadContainsMain_ThenNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/main...abc`]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).headContains("albernhagen/andy-intelligence", "abc", "main")).toBe(
        null,
      );
    });
  });
  describe("listOpenPullRequests", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const pr = (number: number, ref: string, opts: { fork?: boolean; base?: string } = {}) => ({
      number,
      html_url: `https://github.com/albernhagen/andy-intelligence/pull/${number}`,
      head: {
        ref,
        repo: { full_name: opts.fork ? "someone/fork" : "albernhagen/andy-intelligence" },
      },
      base: {
        ref: opts.base ?? "main",
        repo: { full_name: "albernhagen/andy-intelligence", default_branch: "main" },
      },
    });

    it("GivenOpenPrs_WhenListedByPrefix_ThenOnlyOwnBranchesIntoTheDefaultBranchWithThePrefix", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls`]: () =>
          json(200, [
            pr(9, "brief/ai-2026"),
            pr(8, "brief/ai-fork", { fork: true }),
            pr(7, "brief/ai-other-base", { base: "dev" }),
            pr(6, "feature/x"),
          ]),
      });
      expect(
        await host(fetch).listOpenPullRequests("albernhagen/andy-intelligence", "brief/ai-"),
      ).toEqual([
        {
          number: 9,
          url: "https://github.com/albernhagen/andy-intelligence/pull/9",
          branch: "brief/ai-2026",
        },
      ]);
      const url = new URL(String(fetch.mock.calls.at(-1)![0]));
      expect(url.searchParams.get("state")).toBe("open");
    });

    it("GivenMoreThanAPageOfOpenPrs_WhenListed_ThenLaterPagesAreReadUpToTheCap", async () => {
      const pages: number[] = [];
      const base = fakeGitHub(installed);
      const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        if (url.pathname !== `${R}/pulls`) return base(input, init);
        const page = Number(url.searchParams.get("page"));
        pages.push(page);
        // Every page is full, and the brief PR sits on page 3.
        return json(
          200,
          Array.from({ length: 100 }, (_, i) =>
            pr(10_000 - page * 100 - i, page === 3 && i === 0 ? "brief/ai-old" : `feature/${i}`),
          ),
        );
      });
      const found = await host(fetch).listOpenPullRequests(
        "albernhagen/andy-intelligence",
        "brief/ai-",
      );
      expect(found?.map((p) => p.branch)).toEqual(["brief/ai-old"]);
      expect(pages).toEqual([1, 2, 3, 4, 5]);
    });

    it("GivenTheAppIsNotInstalled_WhenListed_ThenNull", async () => {
      const fetch = fakeGitHub({
        "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).listOpenPullRequests("albernhagen/other", "brief/")).toBeNull();
    });
  });

  describe("listOpenPullRequestSummaries", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const pr = (
      number: number,
      login: string,
      type: string,
      opts: { fork?: boolean; base?: string; draft?: boolean } = {},
    ) => ({
      number,
      html_url: `https://github.com/albernhagen/andy-intelligence/pull/${number}`,
      draft: opts.draft ?? false,
      title: `Bump x${"y".repeat(300)}`,
      body: `<!-- x -->\nFixes AI-${number}\nmore`,
      user: { login, type },
      created_at: "2026-12-08T10:00:00Z",
      head: {
        ref: `branch-${number}`,
        sha: "a".repeat(40),
        repo: { full_name: opts.fork ? "someone/fork" : "albernhagen/andy-intelligence" },
      },
      base: {
        ref: opts.base ?? "main",
        repo: { full_name: "albernhagen/andy-intelligence", default_branch: "main" },
      },
    });

    it("GivenOpenPrs_WhenSummarised_ThenEachIntoMainCarriesItsAuthorKindAndFirstLine", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls`]: () =>
          json(200, [
            pr(4, "dependabot[bot]", "Bot"),
            pr(3, "andy-intelligence[bot]", "Bot", { draft: true }),
            pr(2, "albernhagen", "User", { fork: true }),
            pr(1, "albernhagen", "User", { base: "dev" }),
          ]),
      });
      const listing = await host(fetch).listOpenPullRequestSummaries(
        "albernhagen/andy-intelligence",
      );
      expect(listing?.complete).toBe(true);
      expect(listing?.items.map((p) => [p.number, p.authorKind, p.draft, p.fromFork])).toEqual([
        [4, "bot", false, false],
        [3, "app", true, false],
        [2, "user", false, true],
      ]);
      expect(listing?.items[0]).toMatchObject({
        author: "dependabot[bot]",
        bodyFirstLine: "Fixes AI-4",
        headRef: "branch-4",
        createdAt: "2026-12-08T10:00:00.000Z",
      });
      // AI-1310: the title, capped, so the sweep can give an App PR its ticket key.
      expect(listing?.items[0]?.title).toHaveLength(256);
      expect(listing?.items[0]?.title.startsWith("Bump xy")).toBe(true);
    });

    it("GivenTheAppIsNotInstalled_WhenSummarised_ThenNull", async () => {
      const fetch = fakeGitHub({
        "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).listOpenPullRequestSummaries("albernhagen/other")).toBeNull();
    });
  });

  describe("closeProposal", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const HEAD = "a".repeat(40);
    const open = (state = "open", label = "albernhagen:baseline/update-be0f086") => ({
      number: 12,
      state,
      head: { ref: "baseline/update-be0f086", label, sha: HEAD },
    });
    const commits =
      (...authors: string[]) =>
      () =>
        json(
          200,
          authors.map((login, i) => ({
            sha: i === authors.length - 1 ? HEAD : String(i).repeat(40),
            author: { login },
            commit: { author: { name: login } },
          })),
        );
    const APP = "andy-intelligence[bot]";

    it("GivenTheAppsOwnOpenProposal_WhenClosed_ThenItCommentsClosesAndDeletesTheBranch", async () => {
      const calls: string[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(200, open()),
        [`GET ${R}/pulls/12/commits`]: commits(APP),
        [`POST ${R}/issues/12/comments`]: (init) => {
          calls.push(`comment ${(JSON.parse(init?.body as string) as { body: string }).body}`);
          return json(201, {});
        },
        [`PATCH ${R}/pulls/12`]: (init) => {
          calls.push(`state ${(JSON.parse(init?.body as string) as { state: string }).state}`);
          return json(200, {});
        },
        [`DELETE ${R}/git/refs/heads/baseline/update-be0f086`]: () => {
          calls.push("delete");
          return new Response(null, { status: 204 });
        },
      });
      expect(
        await host(fetch).closeProposal(
          "albernhagen/andy-intelligence",
          12,
          HEAD,
          "Superseded by #14",
        ),
      ).toBe(true);
      expect(calls).toEqual(["comment Superseded by #14", "state closed", "delete"]);
    });

    it.each([
      ["closed", () => json(200, open("closed")), commits(APP), HEAD],
      [
        "from a fork",
        () => json(200, open("open", "someone:baseline/update-be0f086")),
        commits(APP),
        HEAD,
      ],
      ["moved since", () => json(200, open()), commits(APP), "b".repeat(40)],
      ["with someone's commit", () => json(200, open()), commits(APP, "albernhagen"), HEAD],
      ["by another bot", () => json(200, open()), commits("other-app[bot]"), HEAD],
      [
        "whose author only names the App",
        () => json(200, open()),
        () =>
          json(200, [
            { sha: HEAD, author: null, commit: { author: { name: "andy-intelligence[bot]" } } },
          ]),
        HEAD,
      ],
    ])("GivenAPr%s_WhenClosed_ThenFalseAndNothingWritten", async (_name, pr, list, expected) => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: pr,
        [`GET ${R}/pulls/12/commits`]: list,
      });
      expect(
        await host(fetch).closeProposal("albernhagen/andy-intelligence", 12, expected, "x"),
      ).toBe(false);
      const paths = fetch.mock.calls.map(
        ([u, init]) => `${init?.method ?? "GET"} ${new URL(u).pathname}`,
      );
      expect(paths.filter((p) => !p.startsWith("GET ") && !p.includes("access_tokens"))).toEqual(
        [],
      );
    });

    it("GivenTheBranchDeleteFails_WhenClosed_ThenStillTrue", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(200, open()),
        [`GET ${R}/pulls/12/commits`]: commits(APP),
        [`POST ${R}/issues/12/comments`]: () => json(201, {}),
        [`PATCH ${R}/pulls/12`]: () => json(200, {}),
        [`DELETE ${R}/git/refs/heads/baseline/update-be0f086`]: () =>
          json(422, { message: "Reference does not exist" }),
      });
      expect(await host(fetch).closeProposal("albernhagen/andy-intelligence", 12, HEAD, "x")).toBe(
        true,
      );
    });

    it("GivenTheAppIsNotInstalled_WhenClosed_ThenFalse", async () => {
      const fetch = fakeGitHub({
        "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).closeProposal("albernhagen/other", 1, HEAD, "x")).toBe(false);
    });
  });

  describe("supersession calls (AI-991)", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const NAME = "albernhagen/andy-intelligence";
    const HEAD = "a".repeat(40);
    const TIP = "c".repeat(40);
    const TRIAL = "d".repeat(40);
    const pull = (over: Record<string, unknown> = {}) => ({
      number: 12,
      state: "open",
      mergeable: true,
      merge_commit_sha: TRIAL,
      head: { ref: "dependabot/npm_and_yarn/vite-7", label: "albernhagen:dependabot/x", sha: HEAD },
      base: { ref: "main", repo: { default_branch: "main" } },
      ...over,
    });
    const trial = (tree: string, parents = [TIP, HEAD]) =>
      fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(200, pull()),
        [`GET ${R}/git/commits/${TRIAL}`]: () =>
          json(200, { tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) }),
        [`GET ${R}/branches/main`]: () =>
          json(200, { commit: { sha: TIP, commit: { tree: { sha: "e".repeat(40) } } } }),
      });

    it("GivenATrialMergeOnTheTip_WhenAsked_ThenWhetherItsTreeIsTheTipsOwn", async () => {
      expect(await host(trial("e".repeat(40))).mergeChangesNothing(NAME, 12, HEAD)).toBe(true);
      expect(await host(trial("f".repeat(40))).mergeChangesNothing(NAME, 12, HEAD)).toBe(false);
    });

    it("GivenAStaleTrialMergeOrAMovedHead_WhenAsked_ThenNull", async () => {
      // Made on an older tip, or on another head.
      const older = trial("e".repeat(40), ["1".repeat(40), HEAD]);
      expect(await host(older).mergeChangesNothing(NAME, 12, HEAD)).toBeNull();
      const other = trial("e".repeat(40), [TIP, "2".repeat(40)]);
      expect(await host(other).mergeChangesNothing(NAME, 12, HEAD)).toBeNull();
      expect(
        await host(trial("e".repeat(40))).mergeChangesNothing(NAME, 12, "b".repeat(40)),
      ).toBeNull();
      // Not mergeable yet (no trial merge), or into another branch.
      for (const over of [
        { mergeable: null },
        { merge_commit_sha: null },
        { base: { ref: "release", repo: { default_branch: "main" } } },
      ]) {
        const fetch = fakeGitHub({
          ...installed,
          [`GET ${R}/pulls/12`]: () => json(200, pull(over)),
        });
        expect(await host(fetch).mergeChangesNothing(NAME, 12, HEAD)).toBeNull();
      }
    });

    it("GivenChangedFiles_WhenPatchesListed_ThenEachPatchOrNullWhenLeftOutOrTooLong", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12/files`]: () =>
          json(200, [
            { filename: "package.json", patch: "+x" },
            { filename: "pnpm-lock.yaml" },
            { filename: "big.json", patch: "x".repeat(CHANGED_PATCH_MAX + 1) },
            { filename: "b.ts", previous_filename: "a.ts", patch: "" },
          ]),
      });
      expect(await host(fetch).listChangedPatches(NAME, 12)).toEqual({
        items: [
          { path: "package.json", previousPath: null, patch: "+x" },
          { path: "pnpm-lock.yaml", previousPath: null, patch: null },
          { path: "big.json", previousPath: null, patch: null },
          { path: "b.ts", previousPath: "a.ts", patch: "" },
        ],
        complete: true,
      });
    });

    it("GivenAnOpenPrAtItsHead_WhenClosed_ThenItCommentsAndClosesAndKeepsTheBranch", async () => {
      const calls: string[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () =>
          json(
            200,
            pull({ head: { ref: "dependabot/x", label: "albernhagen:dependabot/x", sha: HEAD } }),
          ),
        [`POST ${R}/issues/12/comments`]: () => {
          calls.push("comment");
          return json(201, {});
        },
        [`PATCH ${R}/pulls/12`]: () => {
          calls.push("close");
          return json(200, {});
        },
      });
      expect(await host(fetch).closePullRequest(NAME, 12, HEAD, "Superseded")).toBe(true);
      expect(calls).toEqual(["close", "comment"]);
      const deletes = fetch.mock.calls.filter(([, init]) => init?.method === "DELETE");
      expect(deletes).toEqual([]);
    });

    it("GivenTheCloseFails_WhenClosed_ThenItThrowsAndNothingIsCommented", async () => {
      let comments = 0;
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () =>
          json(
            200,
            pull({ head: { ref: "dependabot/x", label: "albernhagen:dependabot/x", sha: HEAD } }),
          ),
        [`POST ${R}/issues/12/comments`]: () => {
          comments++;
          return json(201, {});
        },
        [`PATCH ${R}/pulls/12`]: () => json(502, { message: "Bad Gateway" }),
      });
      await expect(host(fetch).closePullRequest(NAME, 12, HEAD, "Superseded")).rejects.toThrow();
      expect(comments).toBe(0);
    });

    it("GivenTheCommentFails_WhenClosed_ThenTheCloseStillCounts", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () =>
          json(
            200,
            pull({ head: { ref: "dependabot/x", label: "albernhagen:dependabot/x", sha: HEAD } }),
          ),
        [`POST ${R}/issues/12/comments`]: () => json(403, { message: "Forbidden" }),
        [`PATCH ${R}/pulls/12`]: () => json(200, {}),
      });
      expect(await host(fetch).closePullRequest(NAME, 12, HEAD, "Superseded")).toBe(true);
    });

    it.each([
      ["closed", { state: "closed" }, HEAD],
      [
        "from a fork",
        { head: { ref: "dependabot/x", label: "someone:dependabot/x", sha: HEAD } },
        HEAD,
      ],
      [
        "moved since",
        { head: { ref: "dependabot/x", label: "albernhagen:dependabot/x", sha: HEAD } },
        "b".repeat(40),
      ],
    ])("GivenAPr%s_WhenClosed_ThenFalseAndNothingWritten", async (_name, over, expected) => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(200, pull(over)),
      });
      expect(await host(fetch).closePullRequest(NAME, 12, expected, "x")).toBe(false);
      const writes = fetch.mock.calls
        .map(([u, init]) => `${init?.method ?? "GET"} ${new URL(u).pathname}`)
        .filter((p) => !p.startsWith("GET ") && !p.includes("access_tokens"));
      expect(writes).toEqual([]);
    });

    it("GivenAClosedPr_WhenReopened_ThenItOpensThenComments", async () => {
      const calls: string[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(200, pull({ state: "closed", merged: false })),
        [`PATCH ${R}/pulls/12`]: () => {
          calls.push("reopen");
          return json(200, {});
        },
        [`POST ${R}/issues/12/comments`]: () => {
          calls.push("comment");
          return json(201, {});
        },
      });
      expect(await host(fetch).reopenPullRequest(NAME, 12, "Undo")).toBe("reopened");
      expect(calls).toEqual(["reopen", "comment"]);
    });

    it("GivenTheHeadBranchIsGone_WhenReopened_ThenBranchMissing", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(200, pull({ state: "closed", merged: false })),
        [`PATCH ${R}/pulls/12`]: () => json(422, { message: "state cannot be changed" }),
      });
      expect(await host(fetch).reopenPullRequest(NAME, 12, "Undo")).toBe("branch_missing");
    });

    it.each([
      ["merged", { state: "closed", merged: true }, "merged"],
      ["open", { state: "open", merged: false }, "open"],
    ])("GivenAPr%s_WhenReopened_ThenNothingWritten", async (_name, over, outcome) => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(200, pull(over)),
      });
      expect(await host(fetch).reopenPullRequest(NAME, 12, "x")).toBe(outcome);
      const writes = fetch.mock.calls
        .map(([u, init]) => `${init?.method ?? "GET"} ${new URL(u).pathname}`)
        .filter((p) => !p.startsWith("GET ") && !p.includes("access_tokens"));
      expect(writes).toEqual([]);
    });

    it("GivenAnUnknownPr_WhenReopened_ThenMissing", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/pulls/12`]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).reopenPullRequest(NAME, 12, "x")).toBe("missing");
    });
  });
});

describe("conflictsOf (AI-607)", () => {
  it("GivenMergeableStates_WhenRead_ThenOnlyDirtyIsAConflictAndUnknownIsNull", () => {
    expect(conflictsOf("dirty")).toBe(true);
    expect(conflictsOf("behind")).toBe(false);
    expect(conflictsOf("clean")).toBe(false);
    expect(conflictsOf("blocked")).toBe(false);
    expect(conflictsOf("unknown")).toBeNull();
    expect(conflictsOf(null)).toBeNull();
    expect(conflictsOf(undefined)).toBeNull();
  });
});
