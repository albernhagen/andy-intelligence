import { describe, expect, it } from "vitest";
import { Repo, RepoToken } from "../entities";
import { DependencyAlertListing, ImageScanListing, type CodeHost } from "../ports";

/**
 * CodeHost suite. `knownRepo` must exist with the App installed; `unknownRepo` must not (or
 * not have the App). The GitHub adapter runs this against a real repo locally (ADR-0041).
 * @public Used by @andy/github through `exports.gen.ts`, which knip doesn't follow.
 */
export function codeHostContract(
  name: string,
  make: () => Promise<{ host: CodeHost; knownRepo: string; unknownRepo: string }>,
  /** `proposals`: also open real PRs on `knownRepo` (fakes only; the live suite must not). */
  options: { proposals?: boolean } = {},
): void {
  describe(`CodeHost contract: ${name}`, () => {
    it("GivenAnInstalledRepo_WhenRead_ThenItsCanonicalDetailsAreReturned", async () => {
      const { host, knownRepo } = await make();
      const repo = await host.getRepo(knownRepo);
      expect(repo).not.toBeNull();
      expect(Repo.parse(repo)).toEqual(repo);
      expect(repo!.fullName.toLowerCase()).toBe(knownRepo.toLowerCase());
    });

    it("GivenADifferentlyCasedName_WhenRead_ThenTheSameRepoIsReturned", async () => {
      const { host, knownRepo } = await make();
      const repo = await host.getRepo(knownRepo.toUpperCase());
      expect(repo?.fullName.toLowerCase()).toBe(knownRepo.toLowerCase());
    });

    it("GivenARepoWithoutTheApp_WhenRead_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.getRepo(unknownRepo)).toBeNull();
    });

    const itProposes = options.proposals ? it : it.skip;
    const proposal = {
      branch: "brief/contract-test",
      path: "docs/product/brief.md",
      content: "x",
      message: "x",
      title: "x",
      body: "",
    };

    itProposes(
      "GivenAnInstalledRepo_WhenAFileIsProposed_ThenAPrOnThatBranchComesBack",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, proposal);
        expect(pr).toMatchObject({ branch: proposal.branch });
        expect(pr!.number).toBeGreaterThan(0);
        expect(() => new URL(pr!.url)).not.toThrow();
      },
    );

    itProposes("GivenAnExistingBranch_WhenProposedAgain_ThenItThrows", async () => {
      const { host, knownRepo } = await make();
      await host.proposeFile(knownRepo, proposal);
      await expect(host.proposeFile(knownRepo, proposal)).rejects.toThrow();
    });

    itProposes(
      "GivenExtraFiles_WhenProposed_ThenOnePrComesBackAndAnExtraUnderGithubThrows",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, {
          ...proposal,
          branch: "brief/contract-extra",
          extraFiles: [{ path: "docs/product/research.md", content: "x" }],
        });
        expect(pr).toMatchObject({ branch: "brief/contract-extra" });
        await expect(
          host.proposeFile(knownRepo, {
            ...proposal,
            branch: "brief/contract-extra-2",
            extraFiles: [{ path: ".github/workflows/x.yml", content: "x" }],
          }),
        ).rejects.toThrow();
      },
    );

    itProposes(
      "GivenAProposedFile_WhenOpenPrsAreListedByItsBranchPrefix_ThenItIsListedAndOthersAreNot",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, { ...proposal, branch: "brief/list-test" });
        const found = await host.listOpenPullRequests(knownRepo, "brief/list-");
        expect(found?.map((p) => p.number)).toContain(pr!.number);
        expect(await host.listOpenPullRequests(knownRepo, "other/")).toEqual([]);
      },
    );

    itProposes("GivenAPathUnderGithub_WhenProposed_ThenItThrows", async () => {
      const { host, knownRepo } = await make();
      await expect(
        host.proposeFile(knownRepo, { ...proposal, path: ".github/workflows/x.yml" }),
      ).rejects.toThrow();
    });

    itProposes(
      "GivenAnOpenProposal_WhenClosed_ThenItIsNoLongerListedAndASecondCloseIsFalse",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFile(knownRepo, { ...proposal, branch: "brief/close-test" });
        const head = (await host.listPullRequestCommits(knownRepo, pr!.number)).items.at(-1)!.sha;
        expect(await host.appOnlyHead(knownRepo, pr!.number)).toBe(head);
        expect(await host.closeProposal(knownRepo, pr!.number, "f".repeat(40), "moved")).toBe(
          false,
        );
        expect(await host.closeProposal(knownRepo, pr!.number, head, "Superseded")).toBe(true);
        const found = await host.listOpenPullRequests(knownRepo, "brief/close-");
        expect(found?.map((p) => p.number)).not.toContain(pr!.number);
        expect(await host.closeProposal(knownRepo, pr!.number, head, "again")).toBe(false);
      },
    );

    it("GivenARepoWithoutTheApp_WhenAProposalIsClosed_ThenFalse", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.closeProposal(unknownRepo, 1, "a".repeat(40), "x")).toBe(false);
      expect(await host.appOnlyHead(unknownRepo, 1)).toBeNull();
    });

    it("GivenAPrTheAppDidNotPropose_WhenClosed_ThenFalse", async () => {
      const { host, knownRepo } = await make();
      expect(await host.closeProposal(knownRepo, 987_654, "a".repeat(40), "x")).toBe(false);
      expect(await host.appOnlyHead(knownRepo, 987_654)).toBeNull();
    });

    it("GivenARepoWithoutTheApp_WhenOpenPrsAreListed_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.listOpenPullRequests(unknownRepo, "brief/")).toBeNull();
    });

    it("GivenARepoWithoutTheApp_WhenAFileIsProposed_ThenNullAndNothingOpens", async () => {
      const { host, unknownRepo } = await make();
      const proposal = {
        branch: "brief/contract-test",
        path: "docs/product/brief.md",
        content: "x",
        message: "x",
        title: "x",
        body: "",
      };
      expect(await host.proposeFile(unknownRepo, proposal)).toBeNull();
    });

    const baseline = {
      branch: "baseline/contract-test",
      files: [{ path: "docs/contract-test.md", content: "x" }],
      message: "x",
      title: "x",
      body: "",
    };

    itProposes(
      "GivenAnInstalledRepo_WhenABaselineIsProposed_ThenAPrOnThatBranchComesBack",
      async () => {
        const { host, knownRepo } = await make();
        const pr = await host.proposeFiles(knownRepo, baseline);
        expect(pr).toMatchObject({ branch: baseline.branch });
        expect(pr!.number).toBeGreaterThan(0);
      },
    );

    itProposes("GivenAnExistingBaselineBranch_WhenProposedAgain_ThenItThrows", async () => {
      const { host, knownRepo } = await make();
      await host.proposeFiles(knownRepo, baseline);
      await expect(host.proposeFiles(knownRepo, baseline)).rejects.toThrow();
    });

    it("GivenANestedWorkflowOrOtherAgentPath_WhenABaselineIsProposed_ThenItThrows", async () => {
      // ADR-0202: top-level workflow files and `.claude/settings.json` are allowed; nothing else there.
      const { host, knownRepo } = await make();
      for (const path of [".github/workflows/sub/ci.yml", ".claude/settings.local.json"]) {
        await expect(
          host.proposeFiles(knownRepo, { ...baseline, files: [{ path, content: "x" }] }),
        ).rejects.toThrow();
      }
    });

    // AI-1435: the packages PR.
    const packages = {
      branch: "packages/contracttest",
      baseSha: "a".repeat(40),
      files: [
        { path: "package.json", content: "{}" },
        { path: "pnpm-lock.yaml" as const, content: "x" },
      ],
      message: "x",
      title: "x",
      body: "",
    };

    it("GivenAFileOutsideTheManifestsAndLockfile_WhenPackagesAreProposed_ThenItThrows", async () => {
      const { host, knownRepo } = await make();
      for (const path of ["src/index.ts", "../package.json", ".github/workflows/ci.yml"]) {
        const files = [{ path, content: "x" }, packages.files[1]!];
        await expect(host.proposePackages(knownRepo, { ...packages, files })).rejects.toThrow();
      }
    });

    it("GivenARepoWithoutTheApp_WhenPackagesAreProposed_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.proposePackages(unknownRepo, packages)).toBeNull();
    });

    it("GivenARepoWithoutTheApp_WhenABaselineIsProposed_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.proposeFiles(unknownRepo, baseline)).toBeNull();
    });

    it("GivenARepo_WhenItsAppAccessIsRead_ThenAccessOrNullComesBack", async () => {
      // AI-563: whether the installation accepted workflows, and where to accept it.
      const { host, knownRepo, unknownRepo } = await make();
      const access = await host.appAccess(knownRepo);
      expect(typeof access?.workflows).toBe("boolean");
      expect(access?.acceptUrl).toMatch(/^https:\/\//);
      expect(await host.appAccess(unknownRepo)).toBeNull();
    });

    it("GivenAnInstalledRepo_WhenASettingIsRead_ThenAStatusComesBack", async () => {
      const { host, knownRepo } = await make();
      const read = await host.readRepoSetting(knownRepo, "labels/no-such-label-contract-test");
      expect(read?.status).toBeGreaterThanOrEqual(200);
    });

    it("GivenAnUnsafeSubpathOrUnknownRepo_WhenASettingIsRead_ThenItThrowsOrIsNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      await expect(host.readRepoSetting(knownRepo, "../../orgs/x")).rejects.toThrow();
      expect(await host.readRepoSetting(unknownRepo, "")).toBeNull();
    });

    it("GivenARepo_WhenItsDependencyAlertsAreListed_ThenAListingOrNullComesBack", async () => {
      // AI-498: a listing (or a reason it couldn't be read) for a known repo; null for unknown.
      const { host, knownRepo, unknownRepo } = await make();
      const listing = await host.listDependencyAlerts(knownRepo);
      expect(DependencyAlertListing.safeParse(listing).success).toBe(true);
      expect(await host.listDependencyAlerts(unknownRepo)).toBeNull();
    });

    it("GivenARepo_WhenItsImageScanFindingsAreListed_ThenAListingOrNullComesBack", async () => {
      // AI-618: a listing (or a reason it couldn't be read) for a known repo; null for unknown.
      const { host, knownRepo, unknownRepo } = await make();
      const listing = await host.listImageScanFindings(knownRepo);
      expect(ImageScanListing.safeParse(listing).success).toBe(true);
      expect(await host.listImageScanFindings(unknownRepo)).toBeNull();
    });

    it("GivenAnInstalledRepo_WhenItsDefaultBranchIsRead_ThenItsTipShaComesBack", async () => {
      const { host, knownRepo } = await make();
      const repo = await host.getRepo(knownRepo);
      expect(await host.branchSha(knownRepo, repo!.defaultBranch)).toMatch(/^[0-9a-f]{40}$/);
    });

    it("GivenAMissingBranchOrRepo_WhenItsTipIsRead_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.branchSha(knownRepo, "no-such-branch-zz")).toBeNull();
      expect(await host.branchSha(unknownRepo, "main")).toBeNull();
    });

    it("GivenAMalformedName_WhenRead_ThenNull", async () => {
      const { host } = await make();
      expect(await host.getRepo("../etc/passwd")).toBeNull();
      expect(await host.getRepo("no-slash")).toBeNull();
    });

    it("GivenAnInstalledRepo_WhenListingInstalledRepos_ThenItIsListed", async () => {
      const { host, knownRepo } = await make();
      const repos = await host.listInstalledRepos();
      repos.forEach((r) => expect(Repo.parse(r)).toEqual(r));
      expect(repos.map((r) => r.fullName.toLowerCase())).toContain(knownRepo.toLowerCase());
    });

    it("GivenAnInstalledRepo_WhenATokenIsIssued_ThenItIsValidForAboutAnHour", async () => {
      const { host, knownRepo } = await make();
      const token = await host.issueRepoToken(knownRepo);
      expect(RepoToken.parse(token)).toEqual(token);
      const ms = Date.parse(token!.expiresAt) - Date.now();
      expect(ms).toBeGreaterThan(30 * 60 * 1000);
      expect(ms).toBeLessThanOrEqual(61 * 60 * 1000);
    });

    it("GivenARepoWithoutTheApp_WhenATokenIsRequested_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.issueRepoToken(unknownRepo)).toBeNull();
      expect(await host.issueRepoToken("../x")).toBeNull();
    });

    it("GivenARepoWithoutTheApp_WhenAWorkflowIsDispatched_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.dispatchWorkflow(unknownRepo, "agent-run.yml", {})).toBeNull();
      expect(await host.dispatchWorkflow("../x", "agent-run.yml", {})).toBeNull();
    });

    it("GivenAnUnknownWorkflowRun_WhenRead_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.getWorkflowRun(knownRepo, "999999999999")).toBeNull();
      expect(await host.getWorkflowRun(unknownRepo, "1")).toBeNull();
    });

    it("GivenARepoWithoutTheApp_WhenAskedForACommitsWorkflowRun_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.hasWorkflowRun(unknownRepo, "deploy.yml", "a".repeat(40))).toBeNull();
    });

    it("GivenAnUnknownRun_WhenItsApprovalsAreRead_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.listRunApprovals(knownRepo, "999999999999")).toBeNull();
      expect(await host.listRunApprovals(unknownRepo, "1")).toBeNull();
    });

    it("GivenAnUnknownPullRequest_WhenRead_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.getPullRequest(knownRepo, 999_999_999)).toBeNull();
      expect(await host.getPullRequest(unknownRepo, 1)).toBeNull();
    });

    it("GivenAMissingFile_WhenRead_ThenNull", async () => {
      const { host, knownRepo } = await make();
      expect(await host.readFile(knownRepo, "no/such/file.txt", "main")).toBeNull();
    });

    it("GivenAMissingFolder_WhenListed_ThenNull", async () => {
      const { host, knownRepo, unknownRepo } = await make();
      expect(await host.listFiles(knownRepo, "no/such/folder", "main")).toBeNull();
      expect(await host.listFiles(unknownRepo, "docs", "main")).toBeNull();
    });

    it("GivenAKnownRepo_WhenItsTreeIsListed_ThenEachPathHasItsModeAndContentId", async () => {
      const { host, knownRepo } = await make();
      const tree = await host.listTree(knownRepo, "main");
      expect(tree?.files.map((f) => f.path)).toEqual(tree?.paths);
      for (const f of tree?.files ?? []) {
        expect(f.mode).toMatch(/^1[0-9]{5}$/);
        expect(f.sha).toMatch(/^[0-9a-f]{40}$/);
      }
    });

    it("GivenAnUnknownRepo_WhenItsTreeIsListed_ThenNull", async () => {
      const { host, unknownRepo } = await make();
      expect(await host.listTree(unknownRepo, "main")).toBeNull();
    });
  });
}
