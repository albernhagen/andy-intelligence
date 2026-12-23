import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { CHANGED_PATCH_MAX } from "@andy/contracts";
import {
  GitHubCodeHost,
  INSTALLATION_CACHE_MS,
  MAX_MERGEABLE_READS,
  REQUIRED_CHECKS_CACHE_MS,
  conflictsOf,
} from "./code-host";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs1", format: "pem" }, // the format GitHub hands out
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Routes GitHub API calls by method + path; anything else is a 500. */
function fakeGitHub(routes: Record<string, (init?: RequestInit, url?: URL) => Response>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    // Octokit encodes `/` in a path parameter (as GitHub accepts it): match the decoded path.
    const route = routes[`${init?.method ?? "GET"} ${decodeURIComponent(url.pathname)}`];
    return route ? route(init, url) : json(500, { message: `unexpected ${url.pathname}` });
  });
}

/** Like GitHub: the run's ID comes back only when the request sets `return_run_details`. */
const dispatches = (init?: RequestInit) =>
  (JSON.parse(String(init?.body ?? "{}")) as { return_run_details?: boolean })
    .return_run_details === true
    ? json(200, {
        workflow_run_id: 123,
        run_url: "https://api.github.com/repos/albernhagen/andy-intelligence/actions/runs/123",
        html_url: "https://github.com/albernhagen/andy-intelligence/actions/runs/123",
      })
    : new Response(null, { status: 204 });

const installed = {
  "GET /repos/albernhagen/andy-intelligence/installation": () =>
    json(200, { id: 42, permissions: { contents: "write", metadata: "read" } }),
  "POST /app/installations/42/access_tokens": () =>
    json(201, {
      token: "ghs_test",
      expires_at: "2099-01-01T00:00:00Z",
      permissions: {},
      repository_selection: "selected",
    }),
  "GET /repos/albernhagen/andy-intelligence": () =>
    json(200, {
      full_name: "albernhagen/andy-intelligence",
      default_branch: "main",
      private: false,
      html_url: "https://github.com/albernhagen/andy-intelligence",
    }),
};

const host = (fetch: typeof globalThis.fetch) =>
  new GitHubCodeHost({ appId: "1", slug: "andy-intelligence", privateKey }, fetch);

describe("GitHubCodeHost", () => {
  it("GivenTheAppIsInstalled_WhenGetRepo_ThenTheRepoIsReadWithAnInstallationToken", async () => {
    const fetch = fakeGitHub(installed);
    expect(await host(fetch).getRepo("albernhagen/andy-intelligence")).toEqual({
      fullName: "albernhagen/andy-intelligence",
      defaultBranch: "main",
      private: false,
      url: "https://github.com/albernhagen/andy-intelligence",
    });
    const repoCall = fetch.mock.calls.find(([u]) => String(u).endsWith("/andy-intelligence"));
    expect(new Headers(repoCall?.[1]?.headers).get("authorization")).toBe("token ghs_test");
    const installCall = fetch.mock.calls.find(([u]) => String(u).endsWith("/installation"));
    expect(new Headers(installCall?.[1]?.headers).get("authorization")).toMatch(/^bearer ey/i);
  });

  it("GivenTheAppIsNotInstalled_WhenGetRepo_ThenNull", async () => {
    const fetch = fakeGitHub({
      "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
    });
    expect(await host(fetch).getRepo("albernhagen/other")).toBeNull();
  });

  it("GivenAMalformedName_WhenGetRepo_ThenNullWithoutCallingGitHub", async () => {
    const fetch = fakeGitHub({});
    expect(await host(fetch).getRepo("../../app")).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("GivenGitHubFails_WhenGetRepo_ThenTheErrorPropagates", async () => {
    const fetch = fakeGitHub({});
    await expect(host(fetch).getRepo("albernhagen/andy-intelligence")).rejects.toMatchObject({
      status: 500,
    });
  });

  it("GivenTwoInstallations_WhenListingRepos_ThenAllReposAreReturnedSorted", async () => {
    const repo = (full_name: string) => ({
      full_name,
      default_branch: "main",
      private: false,
      html_url: `https://github.com/${full_name}`,
    });
    const token = (t: string) => () =>
      json(201, { token: t, expires_at: "2099-01-01T00:00:00Z", permissions: {} });
    const fetch = fakeGitHub({
      "GET /app/installations": () =>
        json(200, [
          { id: 1, permissions: { contents: "write" } },
          { id: 2, permissions: { contents: "write" } },
        ]),
      "POST /app/installations/1/access_tokens": token("t1"),
      "POST /app/installations/2/access_tokens": token("t2"),
      "GET /installation/repositories": () => json(200, { repositories: [repo("b/two")] }),
    });
    const repos = await host(fetch).listInstalledRepos();
    expect(repos.map((r) => r.fullName)).toEqual(["b/two", "b/two"]);
  });

  it("GivenAnInstalledRepo_WhenATokenIsIssued_ThenItIsScopedToThatRepoWithWriteAccess", async () => {
    const fetch = fakeGitHub(installed);
    expect(await host(fetch).issueRepoToken("albernhagen/andy-intelligence")).toEqual({
      token: "ghs_test",
      expiresAt: "2099-01-01T00:00:00Z",
      actor: "andy-intelligence[bot]",
    });
    const call = fetch.mock.calls.find(([u]) => String(u).endsWith("/access_tokens"));
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      repositories: ["andy-intelligence"],
      permissions: { contents: "write", pull_requests: "write" },
    });
  });

  it("GivenTheAppIsNotInstalled_WhenATokenIsRequested_ThenNull", async () => {
    const fetch = fakeGitHub({
      "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
    });
    expect(await host(fetch).issueRepoToken("albernhagen/other")).toBeNull();
  });

  it("GivenAnInstalledRepo_WhenAWorkflowIsDispatched_ThenItRunsOnTheDefaultBranchAndItsIdIsReturned", async () => {
    const fetch = fakeGitHub({
      ...installed,
      "POST /repos/albernhagen/andy-intelligence/actions/workflows/agent-run.yml/dispatches":
        dispatches,
    });
    const dispatch = await host(fetch).dispatchWorkflow(
      "albernhagen/andy-intelligence",
      "agent-run.yml",
      { run_id: "r1", credential: "subscription" },
    );
    expect(dispatch).toEqual({
      id: "123",
      url: "https://github.com/albernhagen/andy-intelligence/actions/runs/123",
    });
    const call = fetch.mock.calls.find(([u]) => String(u).endsWith("/dispatches"));
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      ref: "main",
      inputs: { run_id: "r1", credential: "subscription" },
      return_run_details: true,
    });
  });

  it("GivenGitHubReturnsNoRunId_WhenAWorkflowIsDispatched_ThenItFails", async () => {
    const fetch = fakeGitHub({
      ...installed,
      "POST /repos/albernhagen/andy-intelligence/actions/workflows/agent-run.yml/dispatches": () =>
        new Response(null, { status: 204 }),
    });
    await expect(
      host(fetch).dispatchWorkflow("albernhagen/andy-intelligence", "agent-run.yml", {}),
    ).rejects.toThrow(/run's ID/);
  });

  it("GivenAPathInTheWorkflowName_WhenDispatched_ThenItIsRefused", async () => {
    const fetch = fakeGitHub(installed);
    await expect(
      host(fetch).dispatchWorkflow("albernhagen/andy-intelligence", "../x.yml", {}),
    ).rejects.toThrow(/workflow file/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("GivenACompletedWorkflowRun_WhenRead_ThenItIsMapped", async () => {
    const fetch = fakeGitHub({
      ...installed,
      "GET /repos/albernhagen/andy-intelligence/actions/runs/123": () =>
        json(200, {
          id: 123,
          name: "Agent run r1",
          event: "workflow_dispatch",
          status: "completed",
          conclusion: "success",
          head_branch: "main",
          head_sha: "abc",
          html_url: "https://github.com/albernhagen/andy-intelligence/actions/runs/123",
        }),
    });
    const run = await host(fetch).getWorkflowRun("albernhagen/andy-intelligence", "123");
    expect(run).toMatchObject({ id: "123", status: "completed", conclusion: "success" });
  });

  describe("gate reads and merge", () => {
    const R = "/repos/albernhagen/andy-intelligence";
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
      });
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

    it("GivenACheckWithNotes_WhenAnnotationsRead_ThenTitlesAndMessagesReturnOrNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/check-runs/7/annotations`]: () =>
          json(200, [
            { title: "Changed-line coverage", message: "87.5% (7 of 8)" },
            { title: null, message: "x".repeat(2000) },
          ]),
        [`GET ${R}/check-runs/8/annotations`]: () => json(404, { message: "Not Found" }),
      });
      const notes = await host(fetch).checkAnnotations("albernhagen/andy-intelligence", 7);
      expect(notes?.[0]).toEqual({ title: "Changed-line coverage", message: "87.5% (7 of 8)" });
      expect(notes?.[1]?.title).toBe("");
      expect(notes?.[1]?.message).toHaveLength(1000);
      expect(await host(fetch).checkAnnotations("albernhagen/andy-intelligence", 8)).toBeNull();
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

    it("GivenMoreChecksThanOnePage_WhenListed_ThenIncomplete", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: () =>
          json(200, {
            total_count: 101,
            check_runs: [
              {
                name: "check",
                status: "completed",
                conclusion: "success",
                app: { id: 15368 },
                id: 4,
                html_url: "https://github.com/a/b/runs/4",
                completed_at: "2026-12-10T01:02:03Z",
              },
            ],
          }),
      });
      expect(await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc")).toEqual({
        complete: false,
        items: [
          {
            name: "check",
            status: "completed",
            conclusion: "success",
            sourceId: "15368",
            id: 4,
            url: "https://github.com/a/b/runs/4",
            completedAt: "2026-12-10T01:02:03.000Z",
          },
        ],
      });
    });

    it("GivenChecksAcrossPages_WhenListed_ThenEveryPageIsReadAndComplete", async () => {
      // main's head carried 107 check runs (AI-530): the second page was never read.
      const run = (i: number) => ({
        id: i + 1,
        name: `check-${i}`,
        status: "completed",
        conclusion: "success",
        app: { id: 15368 },
      });
      const pages: number[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) => {
          const page = Number(url?.searchParams.get("page"));
          pages.push(page);
          const from = (page - 1) * 100;
          const runs = Array.from({ length: Math.max(0, Math.min(100, 107 - from)) }, (_, i) =>
            run(from + i),
          );
          return json(200, { total_count: 107, check_runs: runs });
        },
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc");
      expect(checks.complete).toBe(true);
      expect(checks.items).toHaveLength(107);
      expect(checks.items[106]).toMatchObject({ name: "check-106", conclusion: "success" });
      expect(pages).toEqual([1, 2]);
    });

    it("GivenARunRepeatedAcrossPages_WhenListed_ThenIncomplete", async () => {
      // A run created mid-read shifts page 2: id 100 shows twice and one run is never seen.
      const run = (id: number) => ({
        id,
        name: `check-${id}`,
        status: "completed",
        conclusion: "success",
        app: { id: 15368 },
      });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) =>
          json(200, {
            total_count: 107,
            check_runs:
              url?.searchParams.get("page") === "1"
                ? Array.from({ length: 100 }, (_, i) => run(i + 1))
                : Array.from({ length: 7 }, (_, i) => run(i + 100)),
          }),
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc");
      expect(checks.complete).toBe(false);
      expect(checks.items).toHaveLength(106);
    });

    it("GivenNames_WhenListed_ThenEachNameIsQueriedAlone", async () => {
      // main's tip carried 461 runs (AI-530): a verdict reads only the checks it needs.
      const asked: (string | null)[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) => {
          const name = url?.searchParams.get("check_name") ?? null;
          asked.push(name);
          return json(200, {
            total_count: 1,
            check_runs: [
              { id: asked.length, name, status: "completed", conclusion: "success", app: null },
            ],
          });
        },
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc", [
        "ci",
        "lint",
        "ci",
      ]);
      expect(checks.complete).toBe(true);
      expect(checks.items.map((c) => c.name).sort()).toEqual(["ci", "lint"]);
      expect(asked.sort()).toEqual(["ci", "lint"]);
      expect(await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc", [])).toEqual({
        items: [],
        complete: true,
      });
    });

    it("GivenMoreNamesThanTheCap_WhenListed_ThenIncompleteWithNoRead", async () => {
      const fetch = fakeGitHub(installed);
      const names = Array.from({ length: 31 }, (_, i) => `c${i}`);
      expect(
        await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc", names),
      ).toEqual({ items: [], complete: false });
    });

    it("GivenMoreChecksThanThePageCap_WhenListed_ThenIncomplete", async () => {
      const page = (n: number) =>
        Array.from({ length: 100 }, (_, i) => ({
          id: n * 100 + i + 1,
          name: `c${i}`,
          status: "queued",
          conclusion: null,
          app: null,
        }));
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/commits/abc/check-runs`]: (_init, url) =>
          json(200, {
            total_count: 10_000,
            check_runs: page(Number(url?.searchParams.get("page"))),
          }),
      });
      const checks = await host(fetch).listHeadChecks("albernhagen/andy-intelligence", "abc");
      expect(checks.complete).toBe(false);
      expect(checks.items).toHaveLength(500);
    });

    it("GivenAnActionsCheck_WhenItsLogIsRead_ThenTheEndOfTheJobLogReturns", async () => {
      const redirect = (to: string) => () =>
        new Response(null, { status: 302, headers: { location: `https://logs.example${to}` } });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/jobs/7/logs`]: redirect("/blob/7"),
        "GET /blob/7": () => new Response(`start\n${"é".repeat(5000)}\nerror TS2322`),
        [`GET ${R}/actions/jobs/9/logs`]: redirect("/blob/9"),
        "GET /blob/9": () =>
          new Response(
            new ReadableStream({
              pull(controller) {
                controller.enqueue(new Uint8Array(4 * 1024 * 1024));
              },
            }),
          ),
        [`GET ${R}/check-runs/9`]: () => json(200, { output: { title: "too big", summary: null } }),
      });
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 7, 12)).toBe(
        "error TS2322",
      );
      // A log over the byte cap is dropped, not buffered: the check's summary stands in.
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 9, 12)).toBe("too big");
    });

    it("GivenAFailedWorkflowRun_WhenItsLogIsRead_ThenTheFailedJobsLogEndReturns", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/runs/55/jobs`]: () =>
          json(200, {
            total_count: 2,
            jobs: [
              { id: 3, conclusion: "success" },
              { id: 4, conclusion: "failure" },
            ],
          }),
        [`GET ${R}/actions/jobs/4/logs`]: () =>
          new Response(null, { status: 302, headers: { location: "https://logs.example/b4" } }),
        "GET /b4": () => new Response("setup\nstep 2\nError: sandbox refused"),
        [`GET ${R}/actions/runs/56/jobs`]: () => json(404, { message: "Not Found" }),
      });
      const h = host(fetch);
      expect(await h.workflowRunLog("albernhagen/andy-intelligence", "55", 22)).toBe(
        "Error: sandbox refused",
      );
      expect(await h.workflowRunLog("albernhagen/andy-intelligence", "56", 100)).toBeNull();
      expect(await h.workflowRunLog("albernhagen/andy-intelligence", "not-a-run", 100)).toBeNull();
    });

    it("GivenACheckWithoutAJobLog_WhenItsLogIsRead_ThenItsSummaryReturnsOrNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/jobs/7/logs`]: () => json(404, { message: "Not Found" }),
        [`GET ${R}/check-runs/7`]: () =>
          json(200, { output: { title: "2 errors", summary: "a.ts is wrong", text: null } }),
        [`GET ${R}/actions/jobs/8/logs`]: () => json(404, { message: "Not Found" }),
        [`GET ${R}/check-runs/8`]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 7, 1000)).toBe(
        "2 errors\n\na.ts is wrong",
      );
      expect(await host(fetch).checkLog("albernhagen/andy-intelligence", 8, 1000)).toBeNull();
    });

    it("GivenAFailedActionsCheck_WhenRerun_ThenItsJobIsRerunOrARefusalIsFalse", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`POST ${R}/actions/jobs/7/rerun`]: () => json(201, {}),
        [`POST ${R}/actions/jobs/8/rerun`]: () => json(403, { message: "already running" }),
        [`POST ${R}/actions/jobs/9/rerun`]: () => json(500, { message: "boom" }),
      });
      expect(await host(fetch).rerunCheck("albernhagen/andy-intelligence", 7)).toBe(true);
      expect(await host(fetch).rerunCheck("albernhagen/andy-intelligence", 8)).toBe(false);
      await expect(host(fetch).rerunCheck("albernhagen/andy-intelligence", 9)).rejects.toThrow();
    });

    // AI-982 (ADR-0481): the deferral comment, then the review-deferred label, never another.
    it("GivenADeferral_WhenMarked_ThenTheCommentIsPostedBeforeTheOneLabel", async () => {
      const calls: string[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`POST ${R}/issues/12/comments`]: (init) => {
          calls.push(`comment:${JSON.parse(init?.body as string).body}`);
          return json(201, { id: 1 });
        },
        [`POST ${R}/issues/12/labels`]: (init) => {
          calls.push(`labels:${JSON.parse(init?.body as string).labels.join(",")}`);
          return json(200, []);
        },
        [`POST ${R}/issues/13/comments`]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).markReviewDeferred("albernhagen/andy-intelligence", 12, "hi")).toBe(
        true,
      );
      expect(calls).toEqual(["comment:hi", "labels:review-deferred"]);
      expect(await host(fetch).markReviewDeferred("albernhagen/andy-intelligence", 13, "hi")).toBe(
        false,
      );
    });

    it("GivenACheck_WhenPosted_ThenACheckRunIsCreatedOnTheCommit", async () => {
      const bodies: unknown[] = [];
      const fetch = fakeGitHub({
        ...installed,
        [`POST ${R}/check-runs`]: (init) => {
          bodies.push(JSON.parse(init?.body as string));
          return json(201, { id: 1 });
        },
      });
      const sha = "a".repeat(40);
      const posted = await host(fetch).postCheck("albernhagen/andy-intelligence", sha, {
        name: "task-evals",
        status: "completed",
        conclusion: "failure",
        title: "Pass rate dropped",
        summary: "Pass rate 60%.",
        detailsUrl: "https://ai.example.com/settings/models",
      });
      expect(posted).toBe(true);
      expect(bodies).toEqual([
        {
          name: "task-evals",
          head_sha: sha,
          status: "completed",
          conclusion: "failure",
          details_url: "https://ai.example.com/settings/models",
          output: { title: "Pass rate dropped", summary: "Pass rate 60%." },
        },
      ]);
      const running = { status: "in_progress" as const, conclusion: null, detailsUrl: null };
      await host(fetch).postCheck("albernhagen/andy-intelligence", sha, {
        name: "task-evals",
        title: "Running",
        summary: "",
        ...running,
      });
      expect(bodies[1]).toEqual({
        name: "task-evals",
        head_sha: sha,
        status: "in_progress",
        output: { title: "Running", summary: "" },
      });
    });

    it("GivenABadSha_WhenACheckIsPosted_ThenItThrowsBeforeAnyRequest", async () => {
      const fetch = fakeGitHub({ ...installed });
      const check = {
        name: "task-evals" as const,
        status: "in_progress" as const,
        conclusion: null,
        title: "Running",
        summary: "",
        detailsUrl: null,
      };
      await expect(
        host(fetch).postCheck("albernhagen/andy-intelligence", "main", check),
      ).rejects.toThrow(/sha/);
      // Only `task-evals`: a required CI check's name is refused before any request.
      await expect(
        host(fetch).postCheck("albernhagen/andy-intelligence", "a".repeat(40), {
          ...check,
          name: "ci",
        } as never),
      ).rejects.toThrow();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("GivenReviewComments_WhenTheReviewCommentIsRead_ThenTheNewestBotCommentWithTheMarkerReturns", async () => {
      const comment = (login: string, body: string) => ({ user: { login }, body });
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/issues/5/comments`]: (_init, url) =>
          url?.searchParams.get("page") === "1"
            ? json(200, [
                comment("github-actions[bot]", "<!-- adversarial-review -->\nold"),
                // Anyone can start a comment with the marker; only the review bot's count.
                comment("someone", "<!-- adversarial-review -->\nfake"),
                comment("github-actions[bot]", "<!-- security-review -->\nother role"),
                ...Array.from({ length: 97 }, () => comment("someone", "hi")),
              ])
            : json(200, [comment("github-actions[bot]", "<!-- adversarial-review -->\nnewest")]),
        [`GET ${R}/issues/6/comments`]: () => json(404, { message: "Not Found" }),
      });
      const h = host(fetch);
      expect(
        await h.reviewComment("albernhagen/andy-intelligence", 5, "<!-- adversarial-review -->", 6),
      ).toBe("newest");
      expect(
        await h.reviewComment(
          "albernhagen/andy-intelligence",
          6,
          "<!-- adversarial-review -->",
          99,
        ),
      ).toBeNull();
    });

    it("GivenBranchRules_WhenRequiredChecksRead_ThenOnlyStatusChecksReturn", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/rules/branches/main`]: () =>
          json(200, [
            { type: "deletion" },
            {
              type: "required_status_checks",
              parameters: {
                required_status_checks: [
                  { context: "check", integration_id: 15368 },
                  { context: "x" },
                ],
              },
            },
          ]),
      });
      expect(await host(fetch).listRequiredChecks("albernhagen/andy-intelligence", "main")).toEqual(
        [
          { name: "check", sourceId: "15368" },
          { name: "x", sourceId: null },
        ],
      );
    });

    it("GivenACodeScanningRule_WhenRequiredChecksRead_ThenEachToolIsAFlaggedCheck", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/rules/branches/main`]: () =>
          json(200, [
            {
              type: "required_status_checks",
              parameters: { required_status_checks: [{ context: "check" }] },
            },
            {
              type: "code_scanning",
              parameters: {
                code_scanning_tools: [
                  {
                    tool: "CodeQL",
                    security_alerts_threshold: "high_or_higher",
                    alerts_threshold: "errors",
                  },
                ],
              },
            },
          ]),
      });
      expect(await host(fetch).listRequiredChecks("albernhagen/andy-intelligence", "main")).toEqual(
        [
          { name: "check", sourceId: null },
          { name: "CodeQL", sourceId: null, codeScanning: true },
        ],
      );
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
          ]),
      });
      const { items } = await host(fetch).listPullRequestCommits(
        "albernhagen/andy-intelligence",
        5,
      );
      expect(items.map((c) => c.verified)).toEqual([true, false, false, false]);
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
              { type: "blob", path: "src/b.ts" },
              { type: "tree", path: "src" },
              { type: "blob", path: "README.md" },
            ],
          }),
        [`GET ${R}/git/trees/gone`]: () => json(404, { message: "Not Found" }),
      });
      const gh = host(fetch);
      expect(await gh.listTree("albernhagen/andy-intelligence", "main")).toEqual({
        paths: ["README.md", "src/b.ts"],
        truncated: true,
      });
      expect(await gh.listTree("albernhagen/andy-intelligence", "gone")).toBeNull();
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

    it("GivenAnUnknownRef_WhenAskedIfTheHeadContainsMain_ThenNull", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/main...abc`]: () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).headContains("albernhagen/andy-intelligence", "abc", "main")).toBe(
        null,
      );
    });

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
        ([u, init]) => `${init?.method ?? "GET"} ${new URL(u as string).pathname}`,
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
        .map(([u, init]) => `${init?.method ?? "GET"} ${new URL(u as string).pathname}`)
        .filter((p) => !p.startsWith("GET ") && !p.includes("access_tokens"));
      expect(writes).toEqual([]);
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

  describe("appAccess", () => {
    const INSTALL = "GET /repos/albernhagen/andy-intelligence/installation";

    it("GivenAnAcceptedWorkflowsPermission_WhenRead_ThenWorkflowsAndTheSettingsPageComeBack", async () => {
      const url = "https://github.com/settings/installations/42";
      const fetch = fakeGitHub({
        [INSTALL]: () => json(200, { id: 42, html_url: url, permissions: { workflows: "write" } }),
      });
      expect(await host(fetch).appAccess("albernhagen/andy-intelligence")).toEqual({
        workflows: true,
        acceptUrl: url,
      });
    });

    it("GivenWorkflowsNotAccepted_WhenRead_ThenFalseWithAFallbackPage", async () => {
      const fetch = fakeGitHub({
        [INSTALL]: () =>
          json(200, { id: 42, html_url: "javascript:x", permissions: { contents: "write" } }),
      });
      expect(await host(fetch).appAccess("albernhagen/andy-intelligence")).toEqual({
        workflows: false,
        acceptUrl: "https://github.com/settings/installations/42",
      });
    });

    it("GivenNoInstallationOrABadName_WhenRead_ThenNull", async () => {
      const fetch = fakeGitHub({ [INSTALL]: () => json(404, { message: "Not Found" }) });
      expect(await host(fetch).appAccess("albernhagen/andy-intelligence")).toBeNull();
      expect(await host(fetch).appAccess("not a repo")).toBeNull();
    });
  });

  describe("readRepoSetting", () => {
    const R = "/repos/albernhagen/andy-intelligence";

    it("GivenAReadableSetting_WhenRead_ThenItsStatusAndBodyComeBack", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/rulesets`]: () => json(200, [{ id: 1, name: "protect-main" }]),
      });
      expect(
        await host(fetch).readRepoSetting(
          "albernhagen/andy-intelligence",
          "rulesets?includes_parents=false",
        ),
      ).toEqual({ status: 200, data: [{ id: 1, name: "protect-main" }] });
    });

    it("GivenARefusedRead_WhenRead_ThenTheStatusComesBackInsteadOfThrowing", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/actions/permissions`]: () => json(403, { message: "Resource not accessible" }),
      });
      expect(
        await host(fetch).readRepoSetting("albernhagen/andy-intelligence", "actions/permissions"),
      ).toMatchObject({ status: 403 });
    });

    it.each(["../orgs/x", "/user", "a/../../b", "a?x=1#y", "a%2F..%2Fb", "%2e%2e/x"])(
      "GivenTheUnsafeSubpath%s_WhenRead_ThenItThrowsWithoutCallingGitHub",
      async (subpath) => {
        const fetch = fakeGitHub(installed);
        await expect(
          host(fetch).readRepoSetting("albernhagen/andy-intelligence", subpath),
        ).rejects.toThrow(/unsafe/);
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    it("GivenASettingsWrite_WhenWritten_ThenTheBodyIsSentAndARefusalComesBackAsStatus", async () => {
      // AI-429: the rollout's writes; owner/repo in the body can't redirect the call.
      const put = vi.fn((_init?: RequestInit) => json(200, { id: 9 }));
      const fetch = fakeGitHub({
        ...installed,
        [`PUT ${R}/rulesets/9`]: put,
        [`POST ${R}/rulesets`]: () => json(403, { message: "Resource not accessible" }),
      });
      const h = host(fetch);
      const body = { name: "protect-main", owner: "evil" };
      expect(
        await h.writeRepoSetting("albernhagen/andy-intelligence", "PUT", "rulesets/9", body),
      ).toEqual({ status: 200, data: { id: 9 } });
      expect(JSON.parse(String(put.mock.calls[0]![0]!.body))).toMatchObject({
        name: "protect-main",
      });
      expect(
        await h.writeRepoSetting("albernhagen/andy-intelligence", "POST", "rulesets", body),
      ).toMatchObject({ status: 403 });
    });

    it("GivenAWriteOutsideTheBaseline_WhenWritten_ThenItThrowsWithoutCallingGitHub", async () => {
      const fetch = fakeGitHub(installed);
      await expect(
        host(fetch).writeRepoSetting("albernhagen/andy-intelligence", "DELETE", ""),
      ).rejects.toThrow(/not allowed/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("GivenAGrantWithSettingsPermissions_WhenMinted_ThenOnlyTheSettingsCallsCarryThem", async () => {
      // AI-448: the default token keeps the installation's grant (secrets by hand) minus three.
      const granted = {
        contents: "write",
        secrets: "write",
        administration: "write",
        issues: "write",
        security_events: "write",
      };
      const bodies: unknown[] = [];
      const fetch = fakeGitHub({
        ...installed,
        "GET /repos/albernhagen/andy-intelligence/installation": () =>
          json(200, { id: 42, permissions: granted }),
        "POST /app/installations/42/access_tokens": (init) => {
          bodies.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
          return json(201, { token: "ghs_test", expires_at: "2099-01-01T00:00:00Z" });
        },
        [`GET ${R}/rulesets`]: () => json(200, []),
      });
      const h = host(fetch);
      await h.getRepo("albernhagen/andy-intelligence");
      await h.readRepoSetting("albernhagen/andy-intelligence", "rulesets");
      expect(bodies[0]).toEqual({ permissions: { contents: "write", secrets: "write" } });
      expect(bodies[1]).toEqual({});
    });

    it("GivenAnInstallationWithoutKnownPermissions_WhenMinted_ThenItFailsClosed", async () => {
      const fetch = fakeGitHub({
        ...installed,
        "GET /repos/albernhagen/andy-intelligence/installation": () => json(200, { id: 42 }),
      });
      await expect(host(fetch).getRepo("albernhagen/andy-intelligence")).rejects.toThrow(/unknown/);
    });

    it("GivenTheSourceRepoIsRefused_WhenWritten_ThenItThrowsWithoutCallingGitHub", async () => {
      const fetch = fakeGitHub(installed);
      const h = new GitHubCodeHost({ appId: "1", slug: "a", privateKey }, fetch, Date.now, {
        settingsWriteRefused: "albernhagen/andy-intelligence",
      });
      await expect(
        h.writeRepoSetting("Albernhagen/Andy-Intelligence", "PUT", "vulnerability-alerts"),
      ).rejects.toThrow(/source repo/);
      expect(fetch).not.toHaveBeenCalled();
    });

    it("GivenTheAppIsNotInstalled_WhenWritten_ThenNull", async () => {
      const fetch = fakeGitHub({
        "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
      });
      expect(
        await host(fetch).writeRepoSetting("albernhagen/other", "PUT", "vulnerability-alerts"),
      ).toBeNull();
    });

    it("GivenTheAppIsNotInstalled_WhenRead_ThenNull", async () => {
      const fetch = fakeGitHub({
        "GET /repos/albernhagen/other/installation": () => json(404, { message: "Not Found" }),
      });
      expect(await host(fetch).readRepoSetting("albernhagen/other", "")).toBeNull();
    });
  });

  describe("read caches and quota (AI-574)", () => {
    const R = "/repos/albernhagen/andy-intelligence";
    const NAME = "albernhagen/andy-intelligence";
    const calls = (fetch: ReturnType<typeof fakeGitHub>, suffix: string) =>
      fetch.mock.calls.filter(([u]) =>
        decodeURIComponent(new URL(u instanceof Request ? u.url : u).pathname).endsWith(suffix),
      ).length;

    it("GivenTwoReads_WhenWithinTheCacheWindow_ThenTheInstallationAndRepoAreLookedUpOnce", async () => {
      const fetch = fakeGitHub(installed);
      let now = 0;
      const h = new GitHubCodeHost({ appId: "1", slug: "s", privateKey }, fetch, () => now);
      await h.getRepo(NAME);
      await h.getRepo(NAME);
      expect(calls(fetch, "/installation")).toBe(1);
      expect(calls(fetch, R)).toBe(1);
      now += INSTALLATION_CACHE_MS + 1;
      await h.getRepo(NAME);
      expect(calls(fetch, "/installation")).toBe(2);
    });

    it("GivenTheAppIsNotInstalled_WhenAskedAgain_ThenItIsLookedUpAgain", async () => {
      let installedNow = false;
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/installation`]: () =>
          installedNow
            ? json(200, { id: 42, permissions: { contents: "write", metadata: "read" } })
            : json(404, { message: "Not Found" }),
      });
      const h = host(fetch);
      expect(await h.getRepo(NAME)).toBeNull();
      installedNow = true;
      expect(await h.getRepo(NAME)).not.toBeNull();
    });

    it("GivenTwoCommits_WhenComparedTwice_ThenGitHubIsAskedOnceButABranchIsAskedEachTime", async () => {
      const head = "a".repeat(40);
      const base = "b".repeat(40);
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/compare/${base}...${head}`]: () => json(200, { status: "ahead" }),
        [`GET ${R}/compare/main...${head}`]: () => json(200, { status: "behind" }),
      });
      const h = host(fetch);
      expect(await h.headContains(NAME, head, base)).toBe(true);
      expect(await h.headContains(NAME, head, base)).toBe(true);
      expect(calls(fetch, `/compare/${base}...${head}`)).toBe(1);
      await h.headContains(NAME, head, "main");
      await h.headContains(NAME, head, "main");
      expect(calls(fetch, `/compare/main...${head}`)).toBe(2);
    });

    it("GivenRequiredChecks_WhenReadTwiceWithinAMinute_ThenTheRulesAreReadOnce", async () => {
      const fetch = fakeGitHub({
        ...installed,
        [`GET ${R}/rules/branches/main`]: () => json(200, []),
      });
      let now = 0;
      const h = new GitHubCodeHost({ appId: "1", slug: "s", privateKey }, fetch, () => now);
      await h.listRequiredChecks(NAME, "main");
      await h.listRequiredChecks(NAME, "main");
      expect(calls(fetch, "/rules/branches/main")).toBe(1);
      now += REQUIRED_CHECKS_CACHE_MS + 1;
      await h.listRequiredChecks(NAME, "main");
      expect(calls(fetch, "/rules/branches/main")).toBe(2);
    });

    it("GivenGitHubsQuotaBelowAFifth_WhenReadsComeBack_ThenOneWarningIsLoggedPerMinute", async () => {
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      let remaining = 2000;
      const compare = () =>
        new Response(JSON.stringify({ status: "ahead" }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": String(remaining),
            "x-ratelimit-reset": "1700000000",
            "x-ratelimit-resource": "core",
          },
        });
      const fetch = fakeGitHub({ ...installed, [`GET ${R}/compare/main...dev`]: compare });
      let now = 0;
      const h = new GitHubCodeHost({ appId: "1", slug: "s", privateKey }, fetch, () => now);
      const warnings = () =>
        log.mock.calls.filter(
          ([line]) => typeof line === "string" && line.includes("GitHub API quota low"),
        );

      await h.headContains(NAME, "dev", "main");
      expect(warnings()).toHaveLength(0);
      remaining = 900;
      await h.headContains(NAME, "dev", "main");
      await h.headContains(NAME, "dev", "main");
      expect(warnings()).toHaveLength(1);
      expect(JSON.parse(warnings()[0]![0] as string)).toMatchObject({
        severity: "WARNING",
        remaining: 900,
        limit: 5000,
        resource: "core",
        resetsAt: "2023-11-14T22:13:20.000Z",
      });
      now += 60_001;
      await h.headContains(NAME, "dev", "main");
      expect(warnings()).toHaveLength(2);
      log.mockRestore();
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
