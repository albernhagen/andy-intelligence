import { readdirSync, readFileSync } from "node:fs";
import {
  BaselineConfig,
  fakeCleanMerges,
  InMemoryBaselineConfigStore,
  InMemoryCodeHost,
  InMemoryWorkTracker,
  type Project,
  type QueuedCheck,
} from "@andy/contracts";
import { parseReleaseNote, systemReasonOf } from "@andy/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderFiles, type Manifest } from "../../../../platform/baseline/files.mjs";
import { pathsToRead } from "../../../../platform/baseline/plan.mjs";
import {
  BaselineDriftService,
  diffUrl,
  MAX_AUTO_UPDATE_REPOS,
  parseRecord,
} from "./baseline-drift";
import { autoUpdateStart } from "./baseline-update";
import { BASELINE_SOURCE } from "./registration";
import { NEEDS_YOU_TITLE, settingsTicketBody } from "./settings-ticket";
import { liveMainRed } from "./update-failures";

const ROOT = new URL("../../../../", import.meta.url);
const SOURCE_TIP = "e".repeat(40);
const OLD = "d".repeat(40);
const TARGET = "albernhagen/web";
const OWNER = "user:andy";

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});

/** The manifest and its sources as this checkout has them. */
function sourceFiles(): Map<string, string> {
  const read = (p: string) => readFileSync(new URL(p, ROOT), "utf8");
  const manifest = JSON.parse(read("platform/baseline/manifest.json")) as Record<
    string,
    { from: string }[] | string
  >;
  const files = new Map([
    ["platform/baseline/manifest.json", read("platform/baseline/manifest.json")],
  ]);
  for (const key of ["managed", "lines", "seed", "starter"]) {
    for (const f of manifest[key] as { from: string }[]) files.set(f.from, read(f.from));
  }
  return files;
}

/** A host that counts reads, so the caches can be checked. */
class CountingHost extends InMemoryCodeHost {
  reads = 0;
  override async readFile(fullName: string, path: string): Promise<string | null> {
    this.reads++;
    return super.readFile(fullName, path);
  }
}

describe("BaselineDriftService", () => {
  let host: CountingHost;
  let tracker: InMemoryWorkTracker;
  let service: BaselineDriftService;
  let project: Project;
  let target: Map<string, string>;
  let now: Date;

  beforeEach(async () => {
    host = new CountingHost([repo(BASELINE_SOURCE), repo(TARGET)]);
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, SOURCE_TIP);
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), sourceFiles());
    target = new Map([["package.json", "{}\n"]]);
    host.repoFiles.set(TARGET, target);
    tracker = new InMemoryWorkTracker();
    project = await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    now = new Date("2026-12-03T00:00:00Z");
    service = new BaselineDriftService(tracker, host, () => now);
  });

  /** Lands an update PR's files in the repo, as a merge would. */
  const merge = () => {
    for (const f of host.baselineProposals.at(-1)!.proposal.files) target.set(f.path, f.content);
  };
  const repoStatus = async (opts = {}) => {
    const s = (await service.read(project.id, opts)).repos[0]!;
    if (s.state !== "read") throw new Error(`not read: ${s.state}`);
    return s;
  };

  it("GivenARepoWithNoBaseline_WhenRead_ThenEveryFileIsDriftTheAppFixesWorkflowsIncluded", async () => {
    const s = await repoStatus();
    expect(s.upToDate).toBe(false);
    expect(s.record).toBeNull();
    expect(s.latest).toBe(SOURCE_TIP);
    const byPath = new Map(s.drift.map((d) => [d.path, d]));
    expect(byPath.get("lefthook.yml")).toMatchObject({ kind: "missing", fixer: "app" });
    expect(byPath.get(".gitignore")).toMatchObject({ kind: "lines", fixer: "app" });
    expect(byPath.get("AGENTS.md")).toMatchObject({ kind: "seed", fixer: "app" });
    expect(byPath.get(".andy/baseline.json")).toMatchObject({ kind: "record", fixer: "app" });
    expect(byPath.get(".github/workflows/ci.yml")).toMatchObject({ kind: "missing", fixer: "app" });
    expect(byPath.get(".claude/settings.json")).toMatchObject({ fixer: "app" });
    expect(s.appFixable).toBe(s.drift.length);
  });

  it("GivenAnOpenSettingsTicket_WhenRead_ThenItsKeyAndEachRepoWithItsReasonAreReturned", async () => {
    // AI-1408: the page leads with this ticket and Apply settings.
    expect((await service.read(project.id)).settingsTicket).toBeNull();
    const ticket = await tracker.createTicket(
      project.id,
      {
        title: NEEDS_YOU_TITLE,
        type: "chore",
        body: settingsTicketBody(project.id, [{ repo: TARGET, reason: "HTTP 403 (applying v1)" }]),
        needsAttention: true,
        needsYouReason: systemReasonOf("todo", "Settings not applied.", now),
      },
      "system",
    );
    expect((await service.read(project.id)).settingsTicket).toEqual({
      key: ticket.key,
      repos: [{ repo: TARGET, reason: "HTTP 403 (applying v1)" }],
    });
    await tracker.updateTicket(
      project.id,
      ticket.id,
      { stage: { to: "done", forced: true, reason: null } },
      "system",
    );
    expect((await service.read(project.id)).settingsTicket).toBeNull();
  });

  it("GivenAnUpdateMerged_WhenRead_ThenNothingDriftsAndTheRecordIsCurrent", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    const s = await repoStatus({ refresh: true });
    expect(s.record).toMatchObject({ version: SOURCE_TIP, updated: "2026-12-03" });
    expect(s.behind).toBe(false);
    expect(s.drift).toEqual([]);
    expect(s.upToDate).toBe(true);
  });

  it("GivenAnUpToDateRepo_WhenTheKindSwitchesBetweenNoneAndOwnWorkflow_ThenNothingDriftsAndNoPrOpens", async () => {
    // AI-1517: platform files know own-workflow as none, so the switch changes none of them.
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    host.closedProposals.add(3000);
    for (const deployKind of ["own-workflow", "none"] as const) {
      await tracker.updateProject(project.id, { deployKind, deployWorkflow: "deploy-prod.yml" });
      now = new Date(now.getTime() + 60 * 60_000);
      const s = await repoStatus({ refresh: true });
      expect(s).toMatchObject({ upToDate: true, drift: [], record: { deployKind: "none" } });
      expect(await service.autoUpdate()).toEqual([{ repo: TARGET, result: "current" }]);
    }
    expect(host.baselineProposals).toHaveLength(1);
  });

  it("GivenAnUpdatePrOpened_WhenDone_ThenStaleRequiredChecksAreDroppedAtItsCommit", async () => {
    const opened: [string, string][] = [];
    const withHook = new BaselineDriftService(
      tracker,
      host,
      () => now,
      null,
      null,
      (r, sha) => {
        opened.push([r, sha]);
        return Promise.resolve(null);
      },
    );
    const result = await withHook.openUpdate(project.id, TARGET, OWNER);
    expect(result.number).toBeGreaterThan(0);
    expect(opened).toEqual([[TARGET, SOURCE_TIP]]);
  });

  it("GivenAManagedFileEditedByHand_WhenUpdated_ThenThePrOverwritesItButNeverASeed", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    target.set("lefthook.yml", "# edited\n");
    target.set(".github/workflows/ci.yml", "# edited\n");
    target.set("AGENTS.md", "# the project's own rules\n");
    now = new Date("2026-12-03T00:10:00Z");
    const s = await repoStatus();
    expect(s.drift.find((d) => d.path === "lefthook.yml")).toMatchObject({
      kind: "differs",
      fixer: "app",
    });
    expect(s.drift.find((d) => d.path === "AGENTS.md")).toBeUndefined();

    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    const { proposal } = host.baselineProposals.at(-1)!;
    expect(proposal.branch).toBe("baseline/update-fffffff");
    expect(pr.files).toContain("lefthook.yml");
    expect(pr.files).toContain(".andy/baseline.json");
    expect(pr.files).not.toContain("AGENTS.md");
    expect(pr.files).toContain(".github/workflows/ci.yml");
    expect(pr.left).toEqual([]);
    expect(proposal.files.find((f) => f.path === "lefthook.yml")!.content).not.toBe("# edited\n");
    expect(proposal.files.find((f) => f.path === ".github/workflows/ci.yml")!.content).not.toBe(
      "# edited\n",
    );
    expect(proposal.body).toContain("from the project's settings");
    expect(proposal.body).not.toContain("Left for you");
    expect(parseReleaseNote(proposal.body).problems).toEqual([]); // AI-529
  });

  it("GivenOnlyTheRecordMissing_WhenUpdated_ThenThePrWritesTheRecordAlone", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    target.delete(".andy/baseline.json");
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    const s = await repoStatus();
    expect(s.drift.filter((d) => d.fixer === "app").map((d) => d.path)).toEqual([
      ".andy/baseline.json",
    ]);
    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    expect(pr.files).toEqual([".andy/baseline.json"]);
  });

  describe("who merges, in the PR body (AI-978)", () => {
    const recordOnly = async () => {
      await service.openUpdate(project.id, TARGET, OWNER);
      merge();
      target.delete(".andy/baseline.json");
      host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    };
    const body = () => host.baselineProposals.at(-1)!.proposal.body;

    it("GivenAnUpdateOutsideOwnerPathsUnderMergeWhenGreen_WhenOpened_ThenTheBodySaysItMergesOnItsOwn", async () => {
      await recordOnly();
      project = await tracker.updateProject(project.id, { mergeMode: "all-clean" });
      await service.openUpdate(project.id, TARGET, OWNER);
      expect(body()).toContain("It merges on its own once its checks and reviews pass");
      expect(body()).not.toContain("Andy merges it");
    });

    it("GivenAnUpdateOutsideOwnerPathsUnderAStricterMode_WhenOpened_ThenTheBodySaysTheModeLeavesItToAndy", async () => {
      await recordOnly();
      project = await tracker.updateProject(project.id, { mergeMode: "low-risk" });
      await service.openUpdate(project.id, TARGET, OWNER);
      expect(body()).toContain("the project's merge mode leaves merges to him");
    });

    it("GivenAnUpdateOnACodeOwnerPath_WhenOpened_ThenTheBodySaysAndyMergesItAndNamesThePath", async () => {
      await recordOnly();
      target.set("CODEOWNERS", "/.andy/ @albernhagen\n");
      project = await tracker.updateProject(project.id, { mergeMode: "all-clean" });
      await service.openUpdate(project.id, TARGET, OWNER);
      expect(body()).toContain(
        "Andy merges it, because it changes workflows or other files only he merges (`.andy/baseline.json`)",
      );
    });

    it("GivenAnUpdateThatWritesWorkflows_WhenOpened_ThenTheBodySaysAndyMergesIt", async () => {
      project = await tracker.updateProject(project.id, { mergeMode: "all-clean" });
      await service.openUpdate(project.id, TARGET, OWNER);
      expect(body()).toContain("Andy merges it, because it changes workflows");
      expect(body()).toMatch(/`\.github\/workflows\/[^`]+`.* and \d+ more\)/);
    });
  });

  it("GivenARecordOfAnOlderCommit_WhenFilesMatch_ThenItIsBehindButNotDrift", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    const record = JSON.parse(target.get(".andy/baseline.json")!) as Record<string, string>;
    target.set(".andy/baseline.json", JSON.stringify({ ...record, version: OLD }));
    const s = await repoStatus({ refresh: true });
    expect(s.behind).toBe(true);
    expect(s.drift.find((d) => d.path === ".andy/baseline.json")).toBeUndefined();
  });

  it("GivenACachedRead_WhenReadAgainSoon_ThenGitHubFilesAreNotReadAgain", async () => {
    await service.read(project.id);
    const after = host.reads;
    await service.read(project.id);
    expect(host.reads).toBe(after);
    // Past the cache, but nothing moved: the plan is reused with no file reads.
    now = new Date(now.getTime() + 10 * 60_000);
    await service.read(project.id);
    expect(host.reads).toBe(after);
  });

  it("GivenARepoThatMatches_WhenUpdated_ThenRefused", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    await expect(service.openUpdate(project.id, TARGET, OWNER)).rejects.toThrow(
      /already matches the platform files/,
    );
  });

  it("GivenAnOpenUpdatePr_WhenRead_ThenItsLinkIsShownAndCurrentOnlyForThisVersion", async () => {
    expect((await repoStatus()).openPr).toBeNull();
    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    expect((await repoStatus()).openPr).toEqual({ number: pr.number, url: pr.url, current: true });
    // A newer registration PR doesn't hide the current update PR.
    await host.proposeFiles(TARGET, {
      branch: "baseline/1234567",
      message: "m",
      title: "t",
      body: "",
      files: [{ path: "lefthook.yml", content: "x\n" }],
    });
    now = new Date(now.getTime() + 60_000);
    expect((await repoStatus({ refresh: true })).openPr).toMatchObject({ number: pr.number });
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    expect((await repoStatus({ refresh: true })).openPr).toMatchObject({ current: false });
  });

  it("GivenAnUpdateOpenForThisVersion_WhenUpdatedAgain_ThenRefusedAsAlreadyOpen", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    await expect(service.openUpdate(project.id, TARGET, OWNER)).rejects.toThrow(
      /branch baseline\/update-eeeeeee already exists/,
    );
  });

  it("GivenANonOwnerOrAForeignRepo_WhenUpdated_ThenRefused", async () => {
    await expect(service.openUpdate(project.id, TARGET, "system")).rejects.toThrow(
      /only the owner/,
    );
    await expect(service.openUpdate(project.id, "someone/else", OWNER)).rejects.toThrow(
      /not one of this project's repos/,
    );
    expect(host.baselineProposals).toHaveLength(0);
  });

  it("GivenTheSourceRepoAndNoCodeHost_WhenRead_ThenNeitherIsRead", async () => {
    project = await tracker.createProject({
      name: "Two",
      key: "TWO",
      repos: [BASELINE_SOURCE, TARGET],
    });
    const s = await service.read(project.id);
    expect(s.repos[0]).toMatchObject({ repo: BASELINE_SOURCE, state: "source" });
    const off = new BaselineDriftService(tracker, null);
    expect(await off.read(project.id)).toMatchObject({ connected: false, repos: [] });
  });

  it("GivenAnUninstalledRepo_WhenRead_ThenItIsAnErrorNotAThrow", async () => {
    project = await tracker.createProject({
      name: "Gone",
      key: "GONE",
      repos: ["albernhagen/gone"],
    });
    const s = await service.read(project.id);
    expect(s.repos[0]).toMatchObject({ state: "error" });
  });
});

describe("BaselineDriftService.autoUpdate (ADR-0202)", () => {
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let service: BaselineDriftService;

  const addRepo = (
    fullName: string,
    files: Record<string, string> = { "package.json": "{}\n" },
  ) => {
    host.install(repo(fullName));
    host.repoFiles.set(fullName, new Map(Object.entries(files)));
  };

  beforeEach(() => {
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(TARGET)]);
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, SOURCE_TIP);
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), sourceFiles());
    host.repoFiles.set(TARGET, new Map([["package.json", "{}\n"]]));
    tracker = new InMemoryWorkTracker();
    service = new BaselineDriftService(tracker, host, () => new Date("2026-12-04T00:00:00Z"));
  });

  it("GivenARepoBehindTheBaseline_WhenTheSourceMoves_ThenOneUpdatePrOpensWithItsWorkflows", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [BASELINE_SOURCE, TARGET] });
    const outcomes = await service.autoUpdate();
    expect(outcomes).toEqual([
      expect.objectContaining({ repo: TARGET, result: "opened", number: 3000 }),
    ]);
    const { proposal } = host.baselineProposals[0]!;
    expect(proposal.branch).toBe("baseline/update-eeeeeee");
    expect(proposal.files.map((f) => f.path)).toContain(".github/workflows/ci.yml");
    expect(proposal.body).toContain("on its own because the platform files changed");
  });

  it("GivenAnAppOnlyUpdatePrStillOpen_WhenTheSourceMovesAgain_ThenANewPrReplacesIt", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await service.autoUpdate();
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "opened", number: 3001 }),
    ]);
    expect(host.baselineProposals.at(-1)!.proposal.branch).toBe("baseline/update-fffffff");
    // AI-633: the stale one is closed, naming its replacement.
    expect(host.closedWithComment).toEqual([
      { fullName: TARGET, number: 3000, comment: expect.stringContaining("Superseded by #3001") },
    ]);
    expect((await host.listOpenPullRequests(TARGET, "baseline/"))!.map((p) => p.number)).toEqual([
      3001,
    ]);
  });

  it("GivenAnUpdatePrAtThisCommit_WhenTheWebhookIsRedelivered_ThenItStillWaits", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await service.autoUpdate();
    expect(await service.autoUpdate()).toEqual([{ repo: TARGET, result: "waiting", number: 3000 }]);
    expect(host.closedWithComment).toEqual([]);
  });

  it("GivenAnUpdatePrSomeonePushedTo_WhenTheSourceMovesAgain_ThenItHoldsTheRepo", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await service.autoUpdate();
    host.pushedCommits.set(3000, [{ sha: "a".repeat(40), author: "albernhagen" }]);
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    expect(await service.autoUpdate()).toEqual([{ repo: TARGET, result: "waiting", number: 3000 }]);
    expect(host.baselineProposals).toHaveLength(1);
    expect(host.closedWithComment).toEqual([]);
    // Merged or closed: the next move opens one at the new version.
    host.closedProposals.add(3000);
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "opened" }),
    ]);
  });

  it("GivenAnUpdatePrAPersonOnlyUpdatedFromMain_WhenTheSourceMovesAgain_ThenANewPrReplacesIt", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await service.autoUpdate();
    const merge = "a".repeat(40);
    host.pushedCommits.set(3000, [{ sha: merge, author: "albernhagen", verified: true }]);
    fakeCleanMerges(host).add(merge);
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "opened", number: 3001 }),
    ]);
    expect(host.closedWithComment.map((c) => c.number)).toEqual([3000]);
  });

  it("GivenClosingTheStalePrFails_WhenTheSourceMovesAgain_ThenTheNewPrStillOpens", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await service.autoUpdate();
    host.failClose = new Error("boom");
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "opened", number: 3001 }),
    ]);
  });

  it("GivenAnAppOnlyUpdatePrOpen_WhenAndyOpensAnUpdate_ThenTheStaleOneIsClosed", async () => {
    const project = await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await service.autoUpdate();
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    const result = await service.openUpdate(project.id, TARGET, OWNER);
    expect(result.number).toBe(3001);
    expect(host.closedWithComment.map((c) => c.number)).toEqual([3000]);
  });

  it("GivenARepoThatMatchesOrAClosedPrForThisVersion_WhenTheSourceMoves_ThenNothingOpens", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await service.autoUpdate();
    host.closedProposals.add(3000);
    expect(await service.autoUpdate()).toEqual([{ repo: TARGET, result: "current" }]);
    expect(host.baselineProposals).toHaveLength(1);
  });

  it("GivenMoreReposThanTheCapAndADisabledProject_WhenTheSourceMoves_ThenOnlyTheCapIsTried", async () => {
    const names = Array.from({ length: MAX_AUTO_UPDATE_REPOS + 2 }, (_, i) => `albernhagen/r${i}`);
    for (const n of names) addRepo(n);
    await tracker.createProject({ name: "Many", key: "MANY", repos: names });
    addRepo("albernhagen/off");
    const off = await tracker.createProject({
      name: "Off",
      key: "OFF",
      repos: ["albernhagen/off"],
    });
    const all = await tracker.listProjects();
    vi.spyOn(tracker, "listProjects").mockResolvedValue(
      all.map((p) => (p.id === off.id ? { ...p, enabled: false } : p)),
    );
    const outcomes = await service.autoUpdate();
    expect(outcomes.filter((o) => o.result === "opened")).toHaveLength(MAX_AUTO_UPDATE_REPOS);
    expect(outcomes.filter((o) => o.result === "over_cap")).toHaveLength(2);
    expect(outcomes.map((o) => o.repo)).not.toContain("albernhagen/off");
  });

  it("GivenTheFirstReposCurrent_WhenTheSourceMovesOnFreshInstances_ThenLaterReposStillGetTheirPr", async () => {
    // Review finding: the cap must not starve repos past the fifth, with no state kept between
    // runs (the service scales to zero): each run is a fresh service at a new source commit.
    const names = Array.from({ length: MAX_AUTO_UPDATE_REPOS + 2 }, (_, i) => `albernhagen/r${i}`);
    for (const n of names) addRepo(n);
    await tracker.createProject({ name: "Many", key: "MANY", repos: names });
    const reached = new Set<string>();
    for (const tip of ["0", "1", "2", "3", "4", "5", "6"].map((c) => c.repeat(40))) {
      host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, tip);
      const fresh = new BaselineDriftService(tracker, host, () => new Date("2026-12-04T00:00:00Z"));
      for (const o of await fresh.autoUpdate()) if (o.result !== "over_cap") reached.add(o.repo);
      // Merge nothing: close every PR, so the repos stay behind and are read again.
      for (const p of host.baselineProposals) host.closedProposals.add(p.opened.number);
    }
    expect([...reached].sort()).toEqual([...names].sort());
  });

  it("GivenACommitAndACount_WhenTheStartIsPicked_ThenItIsInRangeAndVariesByCommit", () => {
    expect(autoUpdateStart("0".repeat(40), 7)).toBe(0);
    expect(autoUpdateStart("0000000a" + "0".repeat(32), 7)).toBe(3);
    expect(autoUpdateStart("zz", 7)).toBe(0);
    expect(autoUpdateStart("a".repeat(40), 0)).toBe(0);
  });

  it("GivenAnOpenRegistrationPr_WhenTheSourceMoves_ThenNoUpdatePrOpens", async () => {
    await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    await host.proposeFiles(TARGET, {
      branch: "baseline/abc1234",
      files: [{ path: "lefthook.yml", content: "x" }],
      message: "m",
      title: "t",
      body: "",
    });
    expect(await service.autoUpdate()).toEqual([{ repo: TARGET, result: "waiting", number: 3000 }]);
    expect(host.baselineProposals).toHaveLength(1);
  });

  it("GivenAnUninstalledRepoOrNoCodeHost_WhenTheSourceMoves_ThenItFailsQuietly", async () => {
    await tracker.createProject({ name: "Gone", key: "GONE", repos: ["albernhagen/gone"] });
    expect(await service.autoUpdate()).toEqual([
      { repo: "albernhagen/gone", result: "failed", error: "the App isn't installed" },
    ]);
    expect(await new BaselineDriftService(tracker, null).autoUpdate()).toEqual([]);
  });
});

describe("BaselineDriftService: one retry of a failed automatic update (AI-1059)", () => {
  const NOW = new Date("2026-12-04T00:00:00Z");
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let queued: QueuedCheck[];
  let red: string[] | null;
  let service: BaselineDriftService;
  let projectId: string;

  const limited = () => Object.assign(new Error("API rate limit exceeded"), { status: 403 });

  beforeEach(async () => {
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(TARGET)]);
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, SOURCE_TIP);
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), sourceFiles());
    host.repoFiles.set(TARGET, new Map([["package.json", "{}\n"]]));
    tracker = new InMemoryWorkTracker();
    projectId = (await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] })).id;
    queued = [];
    red = null;
    const retry = {
      queue: {
        scheduleCheck: async (c: QueuedCheck) => {
          queued.push(c);
          return "scheduled" as const;
        },
      },
      limitedUntil: () => new Date("2026-12-04T00:30:00Z"),
      now: () => NOW,
    };
    service = new BaselineDriftService(tracker, host, () => NOW, null, null, null, {
      retry,
      mainRed: async () => red,
    });
  });

  const failure = async () => {
    const status = await service.read(projectId);
    const r = status.repos[0]!;
    return r.state === "read" ? r.updateFailure : undefined;
  };

  it("GivenGitHubsLimit_WhenTheUpdateFails_ThenOneRetryIsQueuedAfterTheReset", async () => {
    vi.spyOn(host, "proposeFiles").mockRejectedValueOnce(limited());
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "failed", cause: "rate_limit" }),
    ]);
    expect(queued).toEqual([{ kind: "update_retry", projectId, at: "2026-12-04T00:31:00.000Z" }]);
    expect(await failure()).toEqual(
      expect.objectContaining({ cause: "rate_limit", retryAt: "2026-12-04T00:31:00.000Z" }),
    );
    // The retry after the reset opens the PR and clears the failure.
    expect(await service.retryUpdate(projectId)).toEqual([
      expect.objectContaining({ repo: TARGET, result: "opened" }),
    ]);
    expect(queued).toHaveLength(1);
  });

  it("GivenARedDefaultBranch_WhenTheUpdateRuns_ThenNoPrOpensAndOneRetryIsQueued", async () => {
    red = ["ci / test"];
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "failed", cause: "red_main" }),
    ]);
    expect(host.baselineProposals).toHaveLength(0);
    expect(queued).toEqual([{ kind: "update_retry", projectId, at: "2026-12-04T01:00:00.000Z" }]);
  });

  it("GivenTheRetryFailsToo_WhenItRuns_ThenTheRowShowsTheCauseAndNoOtherRetryIsQueued", async () => {
    red = ["ci / test"];
    await service.autoUpdate();
    expect(await service.retryUpdate(projectId)).toEqual([
      expect.objectContaining({ result: "failed", cause: "red_main" }),
    ]);
    expect(queued).toHaveLength(1);
    expect(await failure()).toEqual({
      cause: "red_main",
      error: "failing checks: ci / test",
      retryAt: null,
      retried: true,
    });
  });

  it("GivenACauseThatDoesntClear_WhenTheUpdateFails_ThenItIsNotRetried", async () => {
    vi.spyOn(host, "proposeFiles").mockRejectedValue(new Error("HTTP 500: boom"));
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ result: "failed", cause: "other" }),
    ]);
    expect(queued).toEqual([]);
    expect(await failure()).toEqual(
      expect.objectContaining({ cause: "other", retryAt: null, retried: false }),
    );
    // A queued retry from another failure leaves this repo alone.
    expect(await service.retryUpdate(projectId)).toEqual([]);
  });

  it("GivenTheProjectReadFails_WhenTheRetryRuns_ThenItReturnsWithoutThrowing", async () => {
    vi.spyOn(tracker, "getProject").mockRejectedValueOnce(new Error("firestore unavailable"));
    await expect(service.retryUpdate(projectId)).resolves.toEqual([]);
    expect(queued).toEqual([]);
  });

  it("GivenTheRetrysSourceReadHitsTheLimit_WhenItFails_ThenTheRowShowsTheCauseAsRetried", async () => {
    vi.spyOn(host, "proposeFiles").mockRejectedValueOnce(limited());
    await service.autoUpdate();
    vi.spyOn(host, "branchSha").mockRejectedValueOnce(limited());
    expect(await service.retryUpdate(projectId)).toEqual([
      expect.objectContaining({ repo: TARGET, result: "failed", cause: "rate_limit" }),
    ]);
    expect(queued).toHaveLength(1);
    expect(await failure()).toEqual(
      expect.objectContaining({ cause: "rate_limit", retryAt: null, retried: true }),
    );
  });

  it("GivenTheRetryFailsForAnotherCause_WhenItRuns_ThenTheRowSaysTheRetryRan", async () => {
    vi.spyOn(host, "proposeFiles").mockRejectedValueOnce(limited());
    await service.autoUpdate();
    vi.spyOn(host, "proposeFiles").mockRejectedValueOnce(new Error("HTTP 500: boom"));
    await service.retryUpdate(projectId);
    expect(await failure()).toEqual(
      expect.objectContaining({ cause: "other", retryAt: null, retried: true }),
    );
  });

  it("GivenTheConfigReadHitsTheLimit_WhenTheUpdateRuns_ThenOneRetryIsQueued", async () => {
    const configs = { get: vi.fn().mockRejectedValue(limited()) };
    const withConfigs = new BaselineDriftService(tracker, host, () => NOW, null, configs, null, {
      retry: {
        queue: {
          scheduleCheck: async (c: QueuedCheck) => {
            queued.push(c);
            return "scheduled" as const;
          },
        },
        limitedUntil: () => null,
        now: () => NOW,
      },
      mainRed: async () => null,
    });
    expect(await withConfigs.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "failed", cause: "rate_limit" }),
    ]);
    expect(queued).toEqual([{ kind: "update_retry", projectId, at: "2026-12-04T00:16:00.000Z" }]);
  });
});

describe("liveMainRed (AI-1059)", () => {
  const NOW = new Date("2026-12-04T00:00:00Z");
  const hold = (since: string) => ({ since, checks: ["ci / test"], raisedAt: null, sha: null });
  const entry = { number: 1 } as never;

  it("GivenAHeldQueueWithAWaitingEntry_WhenRead_ThenItReturnsTheFailingChecks", () => {
    expect(liveMainRed({ entries: [entry], mainRed: hold("2026-12-03T23:00:00Z") }, NOW)).toEqual([
      "ci / test",
    ]);
  });

  it("GivenAStoredHoldWithAnEmptyQueue_WhenRead_ThenItIsStale", () => {
    expect(liveMainRed({ entries: [], mainRed: hold("2026-12-03T23:00:00Z") }, NOW)).toBeNull();
  });

  it("GivenAHoldOlderThanTheCap_WhenRead_ThenItIsStale", () => {
    expect(
      liveMainRed({ entries: [entry], mainRed: hold("2026-12-02T00:00:00Z") }, NOW),
    ).toBeNull();
  });

  it("GivenNoHold_WhenRead_ThenMainIsNotRed", () => {
    expect(liveMainRed({ entries: [entry], mainRed: null }, NOW)).toBeNull();
  });
});

describe("BaselineDriftService with a platform files configuration (AI-585)", () => {
  const KEPT_AT = "c".repeat(40);
  /** A host whose source files read differently at `KEPT_AT`, as an older baseline would. */
  class VersionedHost extends InMemoryCodeHost {
    override async readFile(fullName: string, path: string, ref?: string) {
      const text = await super.readFile(fullName, path);
      return ref === KEPT_AT && text !== null && path === "lefthook.yml" ? `${text}# old\n` : text;
    }
  }
  let host: VersionedHost;
  let tracker: InMemoryWorkTracker;
  let configs: InMemoryBaselineConfigStore;
  let service: BaselineDriftService;
  let project: Project;
  let target: Map<string, string>;
  let now: Date;
  const setting = (state: "off" | "keep-local", reason: string, keptAtVersion: string | null) => ({
    state,
    reason,
    keptAtVersion,
    updatedAt: "2026-12-06T00:00:00.000Z",
    updatedBy: OWNER,
  });
  const configure = async (extra: Partial<BaselineConfig>) => {
    const prior = await configs.get(project.id);
    now = new Date(now.getTime() + 60_000);
    await configs.put(
      BaselineConfig.parse({ projectId: project.id, updatedAt: now.toISOString(), ...extra }),
      prior?.updatedAt ?? null,
    );
  };
  const repoStatus = async () => {
    const s = (await service.read(project.id)).repos[0]!;
    if (s.state !== "read") throw new Error(`not read: ${s.state} ${JSON.stringify(s)}`);
    return s;
  };
  const merge = () => {
    for (const f of host.baselineProposals.at(-1)!.proposal.files) target.set(f.path, f.content);
  };

  beforeEach(async () => {
    host = new VersionedHost([repo(BASELINE_SOURCE), repo(TARGET)]);
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, SOURCE_TIP);
    host.repoFiles.set(BASELINE_SOURCE.toLowerCase(), sourceFiles());
    target = new Map([["package.json", "{}\n"]]);
    host.repoFiles.set(TARGET, target);
    tracker = new InMemoryWorkTracker();
    configs = new InMemoryBaselineConfigStore();
    project = await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    now = new Date("2026-12-06T00:00:00Z");
    service = new BaselineDriftService(tracker, host, () => now, null, configs);
  });

  it("GivenAnOffWorkflowAndAKeptFile_WhenUpdated_ThenNeitherIsWrittenOrDriftAndTheRecordMirrorsThem", async () => {
    await configure({
      items: {
        ".github/workflows/e2e.yml": setting("off", "No UI yet", null),
        "lefthook.yml": setting("keep-local", "Own hooks", SOURCE_TIP),
      },
    });
    target.set("lefthook.yml", "# ours\n");
    const s = await repoStatus();
    const drifted = s.drift.map((d) => d.path);
    expect(drifted).not.toContain(".github/workflows/e2e.yml");
    expect(drifted).not.toContain("lefthook.yml");
    expect(s.deviations).toEqual([
      expect.objectContaining({
        path: ".github/workflows/e2e.yml",
        state: "off",
        reason: "No UI yet",
      }),
      expect.objectContaining({
        path: "lefthook.yml",
        state: "keep-local",
        reason: "Own hooks",
        baselineMoved: false,
        diffUrl: null,
      }),
    ]);

    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    expect(pr.files).not.toContain("lefthook.yml");
    expect(pr.files).not.toContain(".github/workflows/e2e.yml");
    const { proposal } = host.baselineProposals.at(-1)!;
    const record = JSON.parse(
      proposal.files.find((f) => f.path === ".andy/baseline.json")!.content,
    );
    expect(record.overrides).toEqual({
      paths: {
        ".github/workflows/e2e.yml": { state: "off", reason: "No UI yet" },
        "lefthook.yml": { state: "keep-local", reason: "Own hooks" },
      },
      rules: {},
    });
    expect(proposal.body).toContain("Left as this project keeps them (2)");
    expect(proposal.body).toContain("`No UI yet`");
    expect(parseReleaseNote(proposal.body).problems).toEqual([]);

    merge();
    now = new Date(now.getTime() + 60_000);
    const after = (await service.read(project.id, { refresh: true })).repos[0]!;
    expect(after).toMatchObject({ state: "read", upToDate: true });
    expect(target.get("lefthook.yml")).toBe("# ours\n");
  });

  it("GivenTheConfigChangesAfterAnUpdate_WhenRead_ThenTheRecordIsDriftTheAppRewrites", async () => {
    await service.openUpdate(project.id, TARGET, OWNER);
    merge();
    await configure({ items: { "lefthook.yml": setting("off", "Not used", null) } });
    const s = await repoStatus();
    expect(s.drift).toEqual([
      expect.objectContaining({
        path: ".andy/baseline.json",
        note: "records other platform files overrides",
      }),
    ]);
    // Same baseline commit: the config-only update gets its own branch, merges, and clears.
    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    expect(pr.files).toEqual([".andy/baseline.json"]);
    expect(host.baselineProposals.at(-1)!.proposal.branch).toMatch(
      /^baseline\/update-eeeeeee-[0-9a-f]{8}$/,
    );
    merge();
    now = new Date(now.getTime() + 60_000);
    expect((await service.read(project.id, { refresh: true })).repos[0]).toMatchObject({
      state: "read",
      upToDate: true,
    });
    // Back to following everything: the record's overrides go, on yet another branch.
    await configure({});
    const back = await service.openUpdate(project.id, TARGET, OWNER);
    expect(back.files).toEqual([".andy/baseline.json"]);
    const branches = host.baselineProposals.map((p) => p.proposal.branch);
    expect(new Set(branches).size).toBe(branches.length);
  });

  it("GivenProjectChecks_WhenRead_ThenOnesNoCiProjectJobNamesAreShownAndTheRecordMirrorsThem", async () => {
    // `vet` has a name, so GitHub reports "Vet Go", never "vet": listing the ID is missing too.
    await configure({ requiredChecks: ["check-go", "Lint Go", "gone", "vet"] });
    target.set(
      ".github/workflows/ci-project.yml",
      [
        "name: ci-project",
        "on: pull_request",
        "jobs:",
        "  check-go:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: go test ./...",
        "  lint:",
        "    name: Lint Go",
        "    runs-on: ubuntu-latest",
        "  vet:",
        "    name: Vet Go",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: go vet ./...",
        "",
      ].join("\n"),
    );
    expect((await repoStatus()).missingChecks).toEqual(["gone", "vet"]);

    await service.openUpdate(project.id, TARGET, OWNER);
    const { proposal } = host.baselineProposals.at(-1)!;
    const record = JSON.parse(
      proposal.files.find((f) => f.path === ".andy/baseline.json")!.content,
    );
    expect(record.overrides).toEqual({
      paths: {},
      rules: {},
      requiredChecks: ["check-go", "Lint Go", "gone", "vet"],
    });
  });

  it("GivenProjectChecksAndNoCiProjectFile_WhenRead_ThenEveryOneIsMissing", async () => {
    expect((await repoStatus()).missingChecks).toEqual([]);
    await configure({ requiredChecks: ["check-go"] });
    expect((await repoStatus()).missingChecks).toEqual(["check-go"]);
  });

  it("GivenAKeptFileWhoseBaselineChangedSince_WhenRead_ThenItIsFlaggedWithADiffLink", async () => {
    await configure({ items: { "lefthook.yml": setting("keep-local", "Own hooks", KEPT_AT) } });
    const kept = (await repoStatus()).deviations[0]!;
    expect(kept).toMatchObject({ path: "lefthook.yml", baselineMoved: true });
    expect(kept.diffUrl).toBe(diffUrl("lefthook.yml", KEPT_AT, SOURCE_TIP));
    expect(kept.diffUrl).toMatch(
      new RegExp(
        `^https://github.com/${BASELINE_SOURCE}/compare/c{40}\\.\\.\\.e{40}#diff-[0-9a-f]{64}$`,
      ),
    );
  });

  it("GivenAFloorPathStoredOff_WhenUpdated_ThenItIsStillWritten", async () => {
    await configure({
      items: {
        ".github/workflows/secret-scan.yml": setting("off", "Stored before the floor", null),
      },
    });
    expect((await repoStatus()).deviations).toEqual([]);
    const pr = await service.openUpdate(project.id, TARGET, OWNER);
    expect(pr.files).toContain(".github/workflows/secret-scan.yml");
  });

  it("GivenAPausedProject_WhenTheSourceMoves_ThenNoAutomaticPrOpensUntilThePauseEnds", async () => {
    await configure({ autoUpdatePausedUntil: "2026-12-10T00:00:00.000Z" });
    expect(await service.autoUpdate()).toEqual([{ repo: TARGET, result: "paused" }]);
    expect(host.baselineProposals).toEqual([]);
    // The button still opens one.
    await service.openUpdate(project.id, TARGET, OWNER);
    expect(host.baselineProposals).toHaveLength(1);
    host.baselineProposals.length = 0;
    target.clear();
    now = new Date("2026-12-11T00:00:00Z");
    host.branches.set(`${BASELINE_SOURCE.toLowerCase()}#main`, "f".repeat(40));
    expect(await service.autoUpdate()).toEqual([
      expect.objectContaining({ repo: TARGET, result: "opened" }),
    ]);
  });

  it("GivenTheConfigUnreadable_WhenReadOrUpdated_ThenNothingIsWritten", async () => {
    vi.spyOn(configs, "get").mockRejectedValue(new Error("firestore down"));
    expect((await service.read(project.id)).repos[0]).toMatchObject({
      state: "error",
      error: expect.stringContaining("platform files settings"),
    });
    await expect(service.openUpdate(project.id, TARGET, OWNER)).rejects.toThrow("firestore down");
    expect(await service.autoUpdate()).toEqual([
      { repo: TARGET, result: "failed", error: "firestore down", cause: "other" },
    ]);
    expect(host.baselineProposals).toEqual([]);
  });
});

describe("parseRecord", () => {
  it("GivenMissingOrBrokenJson_WhenParsed_ThenNullOrNullFields", () => {
    expect(parseRecord(null)).toBeNull();
    expect(parseRecord("not json")).toEqual({ version: null, updated: null, deployKind: null });
    expect(parseRecord('{"version":"abc","updated":"2026-12-01","deployKind":"none"}')).toEqual({
      version: "abc",
      updated: "2026-12-01",
      deployKind: "none",
    });
  });
});

describe("read caps", () => {
  it("GivenTheManifestInThisCheckout_WhenCounted_ThenItFitsTheSourceReadCap", async () => {
    const { MAX_SOURCE_READS, MAX_TARGET_READS } = await import("./registration");
    const configs = readdirSync(new URL("platform/baseline/github/", ROOT)).filter((f) =>
      f.endsWith(".json"),
    ).length;
    // A manifest that outgrows a cap breaks every platform files PR: raise the cap in that PR.
    expect(sourceFiles().size + configs + 1).toBeLessThanOrEqual(MAX_SOURCE_READS);
    const files = sourceFiles();
    const manifest = JSON.parse(files.get("platform/baseline/manifest.json") ?? "{}") as Manifest;
    for (const deployKind of ["none", "cloud-run"] as const) {
      for (const environments of ["prod-only", "dev-and-prod"] as const) {
        const rendered = renderFiles(manifest, (from) => files.get(from) ?? "", {
          sha: SOURCE_TIP,
          ref: "main",
          deployKind,
          environments,
        });
        const reads = new Set(pathsToRead(rendered)).size;
        expect(reads, `${deployKind}/${environments}`).toBeLessThanOrEqual(MAX_TARGET_READS);
      }
    }
  });
});
