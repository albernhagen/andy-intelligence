import { describe, expect, it, vi } from "vitest";
import { GitHubCodeHost, INSTALLATION_CACHE_MS, REQUIRED_CHECKS_CACHE_MS } from "./code-host";
import { fakeGitHub, host, installed, json, privateKey } from "./code-host.fixtures";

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
          created_at: "2026-12-28T10:00:00Z",
          path: ".github/workflows/agent-run.yml@refs/heads/main",
          triggering_actor: { login: starter },
        }),
    });
    let starter = "andy-intelligence[bot]";
    const run = await host(fetch).getWorkflowRun("albernhagen/andy-intelligence", "123");
    // AI-1433: anyone else's start or re-run isn't the control plane's.
    expect(run).toMatchObject({
      startedByControlPlane: true,
      path: ".github/workflows/agent-run.yml",
    });
    for (starter of ["github-actions[bot]", "andy-intelligence", "albernhagen"]) {
      const other = await host(fetch).getWorkflowRun("albernhagen/andy-intelligence", "123");
      expect(other?.startedByControlPlane).toBe(false);
    }
    expect(run).toMatchObject({
      id: "123",
      status: "completed",
      conclusion: "success",
      createdAt: "2026-12-28T10:00:00Z",
    });
  });

  describe("hasWorkflowRun (AI-1516)", () => {
    const REPO = "albernhagen/andy-intelligence";
    const SHA = "a".repeat(40);
    const runs = `GET /repos/${REPO}/actions/workflows/deploy-prod.yml/runs`;

    it("GivenACommit_WhenAsked_ThenOnlyThatWorkflowsRunsOfThatCommitAnswer", async () => {
      let asked: URL | undefined;
      let found: object[] = [{ id: 1, conclusion: "cancelled" }];
      const fetch = fakeGitHub({
        ...installed,
        [runs]: (_init, url) => {
          asked = url;
          return json(200, { total_count: found.length, workflow_runs: found });
        },
      });
      expect(await host(fetch).hasWorkflowRun(REPO, "deploy-prod.yml", SHA)).toBe(true);
      expect(asked?.searchParams.get("head_sha")).toBe(SHA);
      expect(asked?.searchParams.get("per_page")).toBe("100");
      found = [{ id: 2, conclusion: "skipped" }];
      expect(await host(fetch).hasWorkflowRun(REPO, "deploy-prod.yml", SHA)).toBe(false);
      found = [
        { id: 2, conclusion: "skipped" },
        { id: 3, conclusion: null },
      ];
      expect(await host(fetch).hasWorkflowRun(REPO, "deploy-prod.yml", SHA)).toBe(true);
      found = [];
      expect(await host(fetch).hasWorkflowRun(REPO, "deploy-prod.yml", SHA)).toBe(false);
    });

    it("GivenAnUnknownWorkflowOrAnOutage_WhenAsked_ThenNullOrItThrowsNeverNoRun", async () => {
      const answering = (status: number) =>
        host(fakeGitHub({ ...installed, [runs]: () => json(status, { message: "x" }) }));
      expect(await answering(404).hasWorkflowRun(REPO, "deploy-prod.yml", SHA)).toBeNull();
      await expect(answering(403).hasWorkflowRun(REPO, "deploy-prod.yml", SHA)).rejects.toThrow();
      await expect(answering(404).hasWorkflowRun(REPO, "../x.yml", SHA)).rejects.toThrow(
        /workflow file/,
      );
    });
  });

  it("GivenWaitingRuns_WhenListed_ThenOnlyWaitingRunsAreAskedForUpToTheCap", async () => {
    let asked: URL | undefined;
    const fetch = fakeGitHub({
      ...installed,
      "GET /repos/albernhagen/andy-intelligence/actions/runs": (_init, url) => {
        asked = url;
        return json(200, {
          total_count: 1,
          workflow_runs: [
            {
              id: 9,
              updated_at: "2026-12-26T00:00:00Z",
              pull_requests: [{ number: 4 }, { number: 4 }],
            },
          ],
        });
      },
    });
    expect(await host(fetch).listWaitingRuns("albernhagen/andy-intelligence", 10)).toEqual([
      { id: "9", waitingSince: "2026-12-26T00:00:00Z", prNumbers: [4] },
    ]);
    expect(asked?.searchParams.get("status")).toBe("waiting");
    expect(asked?.searchParams.get("per_page")).toBe("10");
  });

  it("GivenARunWaitingOnEnvironments_WhenRead_ThenTheirNamesComeBack", async () => {
    const fetch = fakeGitHub({
      ...installed,
      "GET /repos/albernhagen/andy-intelligence/actions/runs/9/pending_deployments": () =>
        json(200, [{ environment: { name: "agent" } }, { environment: { name: "review" } }]),
    });
    const h = host(fetch);
    expect(await h.listRunGateEnvironments("albernhagen/andy-intelligence", "9")).toEqual([
      "agent",
      "review",
    ]);
    expect(await h.listRunGateEnvironments("albernhagen/andy-intelligence", "x/1")).toBeNull();
  });

  it("GivenReviewersAnswers_WhenRead_ThenWhoAnsweredWhatComesBack", async () => {
    const answer = (state: string, user: unknown) => ({
      state,
      comment: "",
      environments: [{ id: 1, name: "plan-approval" }],
      user,
    });
    let answers = [
      answer("approved", { login: "albernhagen", type: "User" }),
      answer("rejected", { login: "x[bot]", type: "Bot" }),
      answer("pending", null),
    ];
    const fetch = fakeGitHub({
      ...installed,
      "GET /repos/albernhagen/andy-intelligence/actions/runs/9/approvals": () => json(200, answers),
      "GET /repos/albernhagen/andy-intelligence/actions/runs/8/approvals": () =>
        json(404, { message: "Not Found" }),
      "GET /repos/albernhagen/andy-intelligence/actions/runs/7/approvals": () =>
        json(502, { message: "down" }),
    });
    const read = (id: string) => host(fetch).listRunApprovals("albernhagen/andy-intelligence", id);
    const environments = ["plan-approval"];
    expect(await read("9")).toEqual([
      { state: "approved", environments, by: "albernhagen", byPerson: true },
      { state: "rejected", environments, by: "x[bot]", byPerson: false },
      { state: "pending", environments, by: null, byPerson: false },
    ]);
    expect(await read("8")).toBeNull();
    expect(await read("9/../8")).toBeNull();
    await expect(read("7")).rejects.toThrow();
    answers = [answer("something-new", null)];
    await expect(read("9")).rejects.toThrow();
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

    it("GivenARuleNamingAnotherApp_WhenWritten_ThenItThrowsWithoutCallingGitHub", async () => {
      // AI-1274: the fixture App's id is 1; any other id could make a stranger the approver.
      const fetch = fakeGitHub(installed);
      await expect(
        host(fetch).writeRepoSetting(
          "albernhagen/andy-intelligence",
          "POST",
          "environments/review/deployment_protection_rules",
          { integration_id: 2 },
        ),
      ).rejects.toThrow(/only this App/);
      expect(fetch).not.toHaveBeenCalled();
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
