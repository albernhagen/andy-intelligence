import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import {
  BaselineConfig,
  InMemoryBaselineConfigStore,
  InMemoryCodeHost,
  InMemoryWorkTracker,
  fakeOpenPrs,
  fakeRefFiles,
} from "@andy/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BaselineDriftService } from "./github/baseline-drift";
import { BASELINE_SOURCE } from "./github/registration";
import { PullRequestMerger } from "./merge";
import { MATCH_RETRY_MS, ReleaseMatcher, gitBlobSha } from "./merge-baseline";

/**
 * AI-1432: the release check on the App's own update PRs. Each test opens a real update PR with
 * the update service, puts its files on a branch, changes one thing, and reads what the merge
 * check wrote on the PR.
 */

const ROOT = new URL("../../../", import.meta.url);
const SOURCE = BASELINE_SOURCE.toLowerCase();
const VERSION = "e".repeat(40);
const BASE = "b".repeat(40);
const HEAD = "a".repeat(40);
const TARGET = "albernhagen/web";
const APP = InMemoryCodeHost.APP_LOGIN;
const RECORD = ".andy/baseline.json";
const DOC = "docs/plain-writing.md";
const MATCHES = "**Matches the release.**";
const NO_MATCH = "**Doesn't match the release.**";

const repo = (fullName: string) => ({
  fullName,
  defaultBranch: "main",
  private: false,
  url: `https://github.com/${fullName}`,
});

/** The manifest and its sources as this checkout has them. */
function sourceFiles(): Map<string, string> {
  const read = (p: string) => readFileSync(new URL(p, ROOT), "utf8");
  const path = "platform/baseline/manifest.json";
  const manifest = JSON.parse(read(path)) as Record<string, { from: string }[]>;
  const files = new Map([[path, read(path)]]);
  for (const key of ["managed", "lines", "seed", "starter"]) {
    for (const f of manifest[key]!) files.set(f.from, read(f.from));
  }
  return files;
}

describe("ReleaseMatcher (AI-1432)", () => {
  let now: Date;
  let host: InMemoryCodeHost;
  let tracker: InMemoryWorkTracker;
  let configs: InMemoryBaselineConfigStore;
  let projectId: string;
  /** The target's files: the base branch, and the PR's head. */
  let base: Map<string, string>;
  let head: Map<string, string>;

  beforeEach(async () => {
    now = new Date("2026-12-20T10:00:00.000Z");
    host = new InMemoryCodeHost([repo(BASELINE_SOURCE), repo(TARGET)]);
    host.branches.set(`${SOURCE}#main`, VERSION);
    host.branches.set(`${TARGET}#main`, BASE);
    host.repoFiles.set(SOURCE, sourceFiles());
    base = new Map([
      ["package.json", "{}\n"],
      [".gitignore", "own-output/\n"],
      ["AGENTS.md", "# This project's own rules\n"],
    ]);
    host.repoFiles.set(TARGET, base);
    tracker = new InMemoryWorkTracker();
    configs = new InMemoryBaselineConfigStore();
    const project = await tracker.createProject({ name: "Web", key: "WEB", repos: [TARGET] });
    projectId = project.id;
    await tracker.updateProject(projectId, { mergeMode: "all-clean" });
  });
  afterEach(() => vi.restoreAllMocks());

  /** Opens the App's update PR for the target as PR #7, on a branch with its files. */
  async function openPr() {
    const service = new BaselineDriftService(tracker, host, () => now, null, configs);
    await service.openUpdate(projectId, TARGET, "user:andy");
    const { proposal } = host.baselineProposals.at(-1)!;
    head = new Map(base);
    for (const f of proposal.files) head.set(f.path, f.content);
    fakeRefFiles(host).set(`${TARGET}@${HEAD}`, head);
    const url = `https://github.com/${TARGET}/pull/7`;
    host.pullRequests.set(7, {
      pullRequest: {
        number: 7,
        state: "open",
        draft: false,
        title: proposal.title,
        bodyFirstLine: "_Release note_",
        fromFork: false,
        intoDefaultBranch: true,
        headRef: proposal.branch,
        headSha: HEAD,
        baseRef: "main",
        url,
        labels: [],
      },
      files: {
        items: proposal.files.map((f) => ({ path: f.path, previousPath: null })),
        complete: true,
      },
      checks: { items: [], complete: true },
      commits: { items: [{ sha: HEAD, author: APP, verified: true }], complete: true },
      details: { body: proposal.body, mergedBy: null, mergedAt: null },
    });
    fakeOpenPrs(host).set(TARGET, {
      items: [
        {
          number: 7,
          url,
          draft: false,
          fromFork: false,
          headRef: proposal.branch,
          headSha: HEAD,
          bodyFirstLine: "_Release note_",
          title: proposal.title,
          author: APP,
          authorKind: "app",
          createdAt: "2026-12-20T10:00:05.000Z",
        },
      ],
      complete: true,
    });
    return host.pullRequests.get(7)!;
  }

  const merger = () => {
    const m = new PullRequestMerger(tracker, host, null, () => now);
    m.releases = new ReleaseMatcher(host, configs, () => now);
    return m;
  };
  const body = () => host.pullRequests.get(7)!.details!.body;
  /** Judges PR #7 with the check on: its description after, and the verdict without the check. */
  async function judged() {
    const verdict = await merger().judge(projectId, TARGET, 7);
    const plain = new PullRequestMerger(tracker, host, null, () => now);
    expect(verdict).toEqual(await plain.judge(projectId, TARGET, 7));
    expect(verdict).not.toBeNull();
    return body();
  }

  it("GivenTheAppsUpdatePr_WhenJudged_ThenItMatchesGitignoreLinesAndStarterFilesIncluded", async () => {
    const pr = await openPr();
    const before = pr.details!.body;
    const paths = pr.files.items.map((f) => f.path);
    // The base has its own `.gitignore` and AGENTS.md, and lacks the other starter files.
    expect(paths).toContain(".gitignore");
    expect(head.get(".gitignore")).toMatch(/^own-output\/\n\n# Project baseline/);
    expect(paths).toContain(".github/CODEOWNERS");
    expect(paths).not.toContain("AGENTS.md");
    const after = await judged();
    expect(after).toContain(`${MATCHES} At commit \`aaaaaaa\`, all ${paths.length} changed files`);
    expect(after.startsWith(before.trimEnd())).toBe(true);
  });

  it("GivenOnlyOnePlatformFileOutOfDate_WhenJudged_ThenThatFileAndTheRecordMatch", async () => {
    await openPr();
    for (const [path, text] of head) base.set(path, text);
    base.set(DOC, "old\n");
    base.set(RECORD, base.get(RECORD)!.replace(VERSION, "d".repeat(40)));
    host.baselineProposals.length = 0;
    const pr = await openPr();
    expect(pr.files.items.map((f) => f.path).sort()).toEqual([RECORD, DOC]);
    expect(await judged()).toContain(`${MATCHES} At commit \`aaaaaaa\`, all 2 changed files`);
  });

  it("GivenAProjectThatKeepsAFileLocal_WhenJudged_ThenItsStoredSettingsDecideTheFiles", async () => {
    const by = { updatedAt: "2026-12-19T00:00:00.000Z", updatedBy: "user:andy" };
    const items = { [DOC]: { state: "off", reason: "ours", keptAtVersion: null, ...by } };
    const config = BaselineConfig.parse({ projectId, items, ...by });
    await configs.put(config, null);
    const pr = await openPr();
    expect(pr.files.items.map((f) => f.path)).not.toContain(DOC);
    expect(await judged()).toContain(MATCHES);
    // The settings changed since the PR opened: it no longer holds what they ask for.
    const later = { ...config, items: {}, updatedAt: "2026-12-20T11:00:00.000Z" };
    await configs.put(later, config.updatedAt);
    const after = await judged();
    expect(after).toContain(NO_MATCH);
    expect(after).toContain(`- Missing from this PR: \`${DOC}\``);
    expect(after).not.toContain(MATCHES);
  });

  it("GivenOneExtraFile_WhenJudged_ThenItIsNamed", async () => {
    const pr = await openPr();
    head.set("src/own.ts", "x\n");
    pr.files.items.push({ path: "src/own.ts", previousPath: null });
    const after = await judged();
    expect(after).toContain(NO_MATCH);
    expect(after).toContain("- Not in the release: `src/own.ts`");
  });

  it("GivenOneMissingFile_WhenJudged_ThenItIsNamed", async () => {
    const pr = await openPr();
    head.delete(DOC);
    pr.files.items = pr.files.items.filter((f) => f.path !== DOC);
    expect(await judged()).toContain(`- Missing from this PR: \`${DOC}\``);
  });

  it("GivenOneDifferingByte_WhenJudged_ThenTheFileIsNamed", async () => {
    await openPr();
    head.set("lefthook.yml", `${head.get("lefthook.yml")!} `);
    expect(await judged()).toContain("- Different content or file mode: `lefthook.yml`");
  });

  it("GivenAnEditedStarterFileTheBaseHas_WhenJudged_ThenItIsNotInTheRelease", async () => {
    const pr = await openPr();
    head.set("AGENTS.md", "# Rewritten\n");
    pr.files.items.push({ path: "AGENTS.md", previousPath: null });
    expect(await judged()).toContain("- Not in the release: `AGENTS.md`");
  });

  it("GivenAStarterFileAddedToTheBaseSince_WhenJudged_ThenThePrsCopyIsNotInTheRelease", async () => {
    await openPr();
    base.set(".github/CODEOWNERS", "* @someone\n");
    expect(await judged()).toContain("- Not in the release: `.github/CODEOWNERS`");
  });

  it("GivenAnExecutableFile_WhenJudged_ThenItDiffers", async () => {
    await openPr();
    const tree = (await host.listTree(TARGET, HEAD))!;
    tree.files.find((f) => f.path === DOC)!.mode = "100755";
    vi.spyOn(host, "listTree").mockResolvedValue(tree);
    expect(await judged()).toContain(`- Different content or file mode: \`${DOC}\``);
  });

  it("GivenAnUnverifiedCommitOrSomeoneElses_WhenJudged_ThenItIsNoMatchWithNoRender", async () => {
    const pr = await openPr();
    const [own] = pr.commits.items;
    for (const commit of [
      { sha: HEAD, author: APP },
      { sha: HEAD, author: "someone", verified: true },
    ]) {
      pr.commits.items = [own!, commit];
      const tree = vi.spyOn(host, "listTree");
      expect(await judged()).toContain("not every commit on it is a verified commit by the App");
      expect(tree).not.toHaveBeenCalled();
    }
  });

  it("GivenACutShortFileListOrTree_WhenJudged_ThenItIsNoMatch", async () => {
    const pr = await openPr();
    pr.files.complete = false;
    expect(await judged()).toContain("GitHub cut the list of its files short");
    pr.files.complete = true;
    expect(await judged()).toContain(MATCHES);
    const tree = (await host.listTree(TARGET, HEAD))!;
    vi.spyOn(host, "listTree").mockResolvedValue({ ...tree, truncated: true });
    expect(await judged()).toContain("GitHub cut the list of its files short");
  });

  it("GivenAVersionNotOnMain_WhenJudged_ThenItIsNoMatchAndNothingIsReadAtIt", async () => {
    await openPr();
    host.behindDefault.add("main");
    const read = vi.spyOn(host, "readFile");
    expect(await judged()).toContain("the version it records isn't on");
    expect(read.mock.calls.filter(([, , ref]) => ref === VERSION)).toEqual([]);
  });

  it.each([
    ["no version", { version: "main" }, "names no version with a valid date"],
    ["a later date", { updated: "2026-12-21" }, "names no version with a valid date"],
    ["a date with text", { updated: "2026-12-20 x" }, "names no version with a valid date"],
    ["another field changed", { deployKind: "cloud-run" }, `file mode: \`${RECORD}\``],
  ])("GivenARecordWith %s_WhenJudged_ThenItIsNoMatch", async (_, change, says) => {
    await openPr();
    const record = JSON.parse(head.get(RECORD)!) as object;
    head.set(RECORD, `${JSON.stringify({ ...record, ...change }, null, 2)}\n`);
    const after = await judged();
    expect(after).toContain(NO_MATCH);
    expect(after).toContain(says);
  });

  it("GivenAFailedRead_WhenJudged_ThenItIsNoMatchAndTriedAgainLater", async () => {
    await openPr();
    const contains = vi.spyOn(host, "headContains").mockRejectedValue(new Error("HTTP 502"));
    const m = merger();
    // The verdict's own reads don't use it here: only the version lookup fails.
    await m.judge(projectId, TARGET, 7);
    expect(body()).toContain("couldn't be read or rendered");
    expect(body()).not.toContain("502");
    contains.mockRestore();
    await m.judge(projectId, TARGET, 7);
    expect(body()).toContain(NO_MATCH);
    now = new Date(now.getTime() + MATCH_RETRY_MS);
    await m.judge(projectId, TARGET, 7);
    expect(body()).toContain(MATCHES);
  });

  it("GivenAHeadThatMovesWhileRead_WhenChecked_ThenItIsNoMatch", async () => {
    const pr = await openPr();
    const { listTree } = host;
    vi.spyOn(host, "listTree").mockImplementation(async (...args) => {
      pr.pullRequest.headSha = "c".repeat(40);
      return listTree.apply(host, args);
    });
    await merger().judge(projectId, TARGET, 7);
    expect(body()).toContain(NO_MATCH);
  });

  it("GivenAFinishedCheck_WhenJudgedAgain_ThenNothingIsReadOrWrittenUntilTheHeadOrBaseMoves", async () => {
    await openPr();
    const m = merger();
    await m.judge(projectId, TARGET, 7);
    const tree = vi.spyOn(host, "listTree");
    const edit = vi.spyOn(host, "editPullRequestBody");
    await m.judge(projectId, TARGET, 7);
    expect(tree).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
    host.branches.set(`${TARGET}#main`, "f".repeat(40));
    await m.judge(projectId, TARGET, 7);
    expect(tree).toHaveBeenCalledTimes(1);
  });

  it("GivenADescriptionThatCantBeWritten_WhenJudged_ThenTheVerdictStands", async () => {
    await openPr();
    vi.spyOn(host, "editPullRequestBody").mockRejectedValue(new Error("HTTP 403"));
    expect(await judged()).not.toContain("the release.**");
  });

  it("GivenACheckThatHangs_WhenItsDeadlinePasses_ThenItIsNoMatch", async () => {
    const pr = await openPr();
    vi.spyOn(host, "listTree").mockReturnValue(new Promise(() => undefined));
    const matcher = new ReleaseMatcher(host, configs, () => now, 5);
    const match = await matcher.check({
      project: (await tracker.getProject(projectId))!,
      repo: TARGET,
      pr: pr.pullRequest,
      files: pr.files,
      baseSha: BASE,
      listed: fakeOpenPrs(host).get(TARGET)!.items[0]!,
      commits: pr.commits,
    });
    expect(match.matches).toBe(false);
  });
});

describe("gitBlobSha (AI-1432)", () => {
  it.each(["", "hello\n", "naïve ☂\n"])("GivenText %j_WhenHashed_ThenItIsGitsOwnId", (text) => {
    const git = execFileSync("git", ["hash-object", "--stdin"], { input: text });
    expect(gitBlobSha(text)).toBe(git.toString().trim());
  });
});
