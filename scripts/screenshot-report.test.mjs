import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cleanGitEnv } from "./git-env.mjs";
import {
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  ReportError,
  Skip,
  checkPull,
  findRun,
  isSafeBranch,
  pickImages,
  pickScreens,
  report,
} from "./screenshot-report.mjs";
import { END, START } from "./screenshot-table.mjs";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (text) => Buffer.concat([PNG, Buffer.from(text)]);
const temp = () => mkdtempSync(join(tmpdir(), "report-test-"));
const dirWith = (files, dir = temp()) => {
  mkdirSync(dir, { recursive: true });
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  return dir;
};
/** An artifact folder: `before/` and `after/`. */
const artifact = ({ before = {}, after = {} }) => {
  const dir = temp();
  if (Object.keys(before).length > 0) dirWith(before, join(dir, "before"));
  if (Object.keys(after).length > 0) dirWith(after, join(dir, "after"));
  return dir;
};

describe("pickImages", () => {
  it("GivenPngFiles_WhenPicked_ThenTheirNamesSorted", () => {
    expect(pickImages(dirWith({ "b.png": png("b"), "a-390.png": png("a") }))).toEqual([
      "a-390.png",
      "b.png",
    ]);
  });

  it("GivenNoFolder_WhenPicked_ThenNone", () => {
    expect(pickImages(join(temp(), "missing"))).toEqual([]);
  });

  it("GivenAFileThatIsNotAPng_WhenPicked_ThenItRefuses", () => {
    expect(() => pickImages(dirWith({ "a.png": "#!/bin/sh" }))).toThrow(/not a PNG/);
    expect(() => pickImages(dirWith({ "a.png": "" }))).toThrow(/not a PNG/);
  });

  it("GivenAnUnsafeName_WhenPicked_ThenItRefuses", () => {
    for (const name of ["run.sh", "a b.png", ".hidden.png", "-rf.png", "a.PNG"]) {
      expect(() => pickImages(dirWith({ [name]: png("x") }))).toThrow(/not a safe image name/);
    }
  });

  it("GivenASymlinkOrAFolder_WhenPicked_ThenItRefuses", () => {
    const link = dirWith({ "real.png": png("x") });
    symlinkSync(join(link, "real.png"), join(link, "link.png"));
    expect(() => pickImages(link)).toThrow(/not a regular file/);
    const folder = temp();
    mkdirSync(join(folder, "dir.png"));
    expect(() => pickImages(folder)).toThrow(/not a regular file/);
  });

  it("GivenFilesPastACap_WhenPicked_ThenItRefuses", () => {
    expect(() =>
      pickImages(dirWith({ "big.png": Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]) })),
    ).toThrow(/the cap is/);
    const many = Object.fromEntries(
      Array.from({ length: MAX_IMAGES + 1 }, (_, i) => [`s${i}.png`, png("x")]),
    );
    expect(() => pickImages(dirWith(many))).toThrow(/files in one folder; the cap is/);
  });
});

describe("pickScreens", () => {
  it("GivenAChangedAndANewScreen_ThenEachWithWhetherItIsNew", () => {
    const dir = artifact({
      before: { "board.png": png("old") },
      after: { "board.png": png("new"), "inbox.png": png("n") },
    });
    expect(pickScreens(dir)).toEqual([
      { name: "board.png", isNew: false },
      { name: "inbox.png", isNew: true },
    ]);
  });

  it("GivenAnythingButTheTwoFolders_ThenItRefuses", () => {
    const extra = artifact({ after: { "a.png": png("x") } });
    writeFileSync(join(extra, "run.sh"), "x");
    expect(() => pickScreens(extra)).toThrow(/unexpected entry/);
    const file = temp();
    writeFileSync(join(file, "after"), "x");
    expect(() => pickScreens(file)).toThrow(/not a folder/);
    expect(() => pickScreens(join(temp(), "missing"))).toThrow(/artifact is missing/);
  });

  it("GivenNoAfterImagesOrABeforeWithoutAnAfter_ThenItRefuses", () => {
    expect(() => pickScreens(temp())).toThrow(/no after images/);
    const lone = artifact({ before: { "gone.png": png("x") }, after: { "a.png": png("y") } });
    expect(() => pickScreens(lone)).toThrow(/has no after/);
  });
});

describe("isSafeBranch", () => {
  it("GivenOrdinaryBranchNames_ThenSafe", () => {
    for (const name of ["agent/AI-1/run-1", "claude/project-thread-39jlwi", "m1.2/ticket-core"]) {
      expect(isSafeBranch(name)).toBe(true);
    }
  });

  it("GivenNamesThatCouldBendARefspec_ThenNotSafe", () => {
    for (const name of ["", "a..b", "-x", "a b", "a:b", "+main", "a@{1}", "a/", "a.lock", "a//b"]) {
      expect(isSafeBranch(name)).toBe(false);
    }
    expect(isSafeBranch(undefined)).toBe(false);
  });
});

const HEAD = "b".repeat(40);
const pullOf = (over = {}) => ({
  number: 7,
  state: "open",
  body: "What changed: x",
  head: { sha: HEAD, ref: "agent/AI-1/run-1", repo: { full_name: "o/r" } },
  base: { sha: "a".repeat(40), ref: "main", repo: { default_branch: "main", private: false } },
  ...over,
});

describe("checkPull", () => {
  const check = (pull) => checkPull(pull, { repo: "O/r", renderedSha: HEAD });

  it("GivenAnOpenSameRepoPrAtTheRenderedHead_ThenItsNumberHeadAndBody", () => {
    expect(check(pullOf())).toEqual({
      number: 7,
      headSha: HEAD,
      isPrivate: false,
      defaultBranch: "main",
      body: "What changed: x",
    });
  });

  it("GivenAClosedPrOrAFork_ThenSkipped", () => {
    expect(() => check(pullOf({ state: "closed" }))).toThrow(Skip);
    const head = { ...pullOf().head, repo: { full_name: "evil/r" } };
    expect(() => check(pullOf({ head }))).toThrow(/fork/);
    expect(() => check(pullOf({ head: { ...head, repo: null } }))).toThrow(Skip);
  });

  it("GivenThePrMovedOnSinceTheRender_ThenSkipped", () => {
    const head = { ...pullOf().head, sha: "c".repeat(40) };
    expect(() => check(pullOf({ head }))).toThrow(Skip);
    expect(() => check(pullOf({ head }))).toThrow(/moved on/);
  });

  it("GivenNoHeadCommitOrNumber_ThenRefused", () => {
    expect(() => check(pullOf({ head: { ...pullOf().head, sha: "x" } }))).toThrow(ReportError);
    expect(() => check(pullOf({ number: "7; rm" }))).toThrow(ReportError);
  });

  it("GivenNoPrivacyFlag_ThenTreatedAsPrivate", () => {
    const base = { ...pullOf().base, repo: { default_branch: "main" } };
    expect(check(pullOf({ base, body: null }))).toMatchObject({ isPrivate: true, body: "" });
  });
});

describe("report", () => {
  /** A bare "GitHub" repo with main, and optionally a storage branch holding other PRs' images. */
  function setup({ stored } = {}) {
    const root = temp();
    const remote = join(root, "remote.git");
    const seed = join(root, "seed");
    const run = (cwd, ...args) =>
      execFileSync("git", args, { cwd, encoding: "utf8", env: cleanGitEnv() }).trim();
    mkdirSync(seed);
    run(root, "init", "-q", "--bare", "-b", "main", remote);
    // A fetch without blobs, as the script does against GitHub.
    // A bare repo is named with --git-dir, never found from its folder: the build sandbox sets
    // safe.bareRepository=explicit, which refuses that (AI-785).
    const remoteGit = (...args) => run(root, "--git-dir", remote, ...args);
    remoteGit("config", "uploadpack.allowFilter", "true");
    run(seed, "init", "-q", "-b", "main");
    run(seed, "config", "user.name", "t");
    run(seed, "config", "user.email", "t@example.com");
    writeFileSync(join(seed, "README.md"), "base");
    run(seed, "add", "-A");
    run(seed, "commit", "-q", "-m", "base");
    run(seed, "push", "-q", remote, "main");
    if (stored) {
      run(seed, "checkout", "-q", "--orphan", "screenshots");
      run(seed, "rm", "-rfq", ".");
      for (const [path, data] of Object.entries(stored)) {
        mkdirSync(join(seed, path, ".."), { recursive: true });
        writeFileSync(join(seed, path), data);
      }
      run(seed, "add", "-A");
      run(seed, "commit", "-q", "-m", "stored");
      run(seed, "push", "-q", remote, "screenshots");
    }
    const tip = (branch = "screenshots") => {
      try {
        return remoteGit("rev-parse", "--verify", "-q", `refs/heads/${branch}`);
      } catch {
        return null;
      }
    };
    const files = () =>
      remoteGit("ls-tree", "-r", "--name-only", "screenshots").split("\n").filter(Boolean);
    const blob = (path) => remoteGit("show", `screenshots:${path}`);
    return { remote, remoteGit, tip, files, blob };
  }

  /** A fake GitHub API over the PR; records the PATCH. */
  function api({ pull = pullOf(), guarded = [{ name: "main" }], moveAfter = Infinity } = {}) {
    const calls = [];
    let reads = 0;
    const gh = (args, input) => {
      calls.push(args.join(" "));
      const path = args.find((a) => a.startsWith("repos/"));
      if (args.includes("PATCH")) {
        gh.patched = JSON.parse(input).body;
        return {};
      }
      if (path === "repos/o/r/pulls/7") {
        reads++;
        return reads > moveAfter ? pullOf({ head: { ...pull.head, sha: "c".repeat(40) } }) : pull;
      }
      if (path.startsWith("repos/o/r/branches?protected=true")) return guarded;
      throw new Error(`unexpected call: ${args.join(" ")}`);
    };
    gh.calls = calls;
    return gh;
  }

  const envOf = (remote, imagesDir, over = {}) => ({
    GH_REPO: "o/r",
    PR: "7",
    RENDERED_SHA: HEAD,
    REMOTE_URL: remote,
    ...(imagesDir ? { IMAGES_DIR: imagesDir } : {}),
    ...over,
  });
  const changed = () =>
    artifact({
      before: { "board.png": png("old") },
      after: { "board.png": png("new"), "inbox.png": png("n") },
    });

  it("GivenChangedScreensAndNoStorageBranch_WhenReported_ThenTheBranchIsCreatedAndTheTableWritten", () => {
    const repo = setup();
    const gh = api();
    const out = report({ env: envOf(repo.remote, changed()), gh });
    expect(out).toMatchObject({ screens: 2, table: "updated", sha: repo.tip() });
    expect(repo.files()).toEqual([
      "pr-7/after/board.png",
      "pr-7/after/inbox.png",
      "pr-7/before/board.png",
    ]);
    expect(repo.blob("pr-7/before/board.png")).toBe(png("old").toString());
    expect(repo.remoteGit("log", "--format=%an|%s", "screenshots")).toBe(
      "github-actions[bot]|Screenshots of PR #7 at bbbbbbb",
    );
    expect(gh.patched).toContain("What changed: x");
    expect(gh.patched).toContain(
      `![before](https://raw.githubusercontent.com/o/r/${out.sha}/pr-7/before/board.png)`,
    );
    expect(gh.patched).toContain("| `inbox.png` | new |");
    expect(gh.patched).toContain("fails no check");
  });

  it("GivenAStorageBranchWithOtherPrsAndOldImagesOfThisOne_ThenOnlyThisPrsFolderIsReplaced", () => {
    const repo = setup({
      stored: { "pr-3/after/x.png": png("other"), "pr-7/after/gone.png": png("stale") },
    });
    const before = repo.tip();
    const out = report({ env: envOf(repo.remote, changed()), gh: api() });
    expect(repo.files()).toEqual([
      "pr-3/after/x.png",
      "pr-7/after/board.png",
      "pr-7/after/inbox.png",
      "pr-7/before/board.png",
    ]);
    expect(repo.blob("pr-3/after/x.png")).toBe(png("other").toString());
    // On top of the old head: a plain push, nothing rewritten.
    expect(repo.remoteGit("rev-parse", `${out.sha}^`)).toBe(before);
  });

  it("GivenTheSameScreensAgain_WhenReported_ThenNoNewCommitAndNoEdit", () => {
    const repo = setup();
    const dir = changed();
    const first = api();
    const out = report({ env: envOf(repo.remote, dir), gh: first });
    const again = api({ pull: pullOf({ body: first.patched }) });
    expect(report({ env: envOf(repo.remote, dir), gh: again })).toMatchObject({
      sha: out.sha,
      table: "unchanged",
    });
    expect(again.patched).toBeUndefined();
    expect(repo.tip()).toBe(out.sha);
  });

  it("GivenNoChangedScreenAndAnOldTable_WhenReported_ThenTheTableIsRemovedAndNothingPushed", () => {
    const repo = setup();
    const gh = api({ pull: pullOf({ body: `Note\n\n${START}\nold\n${END}` }) });
    expect(report({ env: envOf(repo.remote, ""), gh })).toEqual({
      screens: 0,
      sha: null,
      table: "removed",
    });
    expect(gh.patched).toBe("Note");
    expect(repo.tip()).toBeNull();
  });

  it("GivenNoChangedScreenAndNoTable_WhenReported_ThenNothingIsEdited", () => {
    const repo = setup();
    const gh = api();
    expect(report({ env: envOf(repo.remote, ""), gh }).table).toBe("unchanged");
    expect(gh.patched).toBeUndefined();
  });

  it("GivenAProtectedOrDefaultStorageBranch_WhenReported_ThenNothingIsPushed", () => {
    const repo = setup();
    const guarded = api({ guarded: [{ name: "main" }, { name: "screenshots" }] });
    expect(() => report({ env: envOf(repo.remote, changed()), gh: guarded })).toThrow(/protected/);
    for (const STORAGE_BRANCH of ["main", "a..b"]) {
      expect(() =>
        report({ env: envOf(repo.remote, changed(), { STORAGE_BRANCH }), gh: api() }),
      ).toThrow(ReportError);
    }
    expect(() =>
      report({ env: envOf(repo.remote, changed()), gh: api({ guarded: null }) }),
    ).toThrow(/protected/);
    expect(repo.tip()).toBeNull();
    expect(repo.tip("main")).not.toBeNull();
  });

  it("GivenAPrivateRepoAForkOrAPrThatMovedOn_WhenReported_ThenSkippedWithNothingPushed", () => {
    const repo = setup();
    const base = { ...pullOf().base, repo: { default_branch: "main", private: true } };
    const fork = { ...pullOf().head, repo: { full_name: "evil/r" } };
    const moved = { ...pullOf().head, sha: "c".repeat(40) };
    for (const pull of [pullOf({ base }), pullOf({ head: fork }), pullOf({ head: moved })]) {
      const gh = api({ pull });
      expect(() => report({ env: envOf(repo.remote, changed()), gh })).toThrow(Skip);
      expect(gh.patched).toBeUndefined();
    }
    expect(repo.tip()).toBeNull();
  });

  it("GivenThePrMovedOnWhileTheImagesWereStored_ThenTheDescriptionIsNotEdited", () => {
    const repo = setup();
    const gh = api({ moveAfter: 1 });
    expect(() => report({ env: envOf(repo.remote, changed()), gh })).toThrow(/moved on/);
    expect(gh.patched).toBeUndefined();
  });

  it("GivenADescriptionThatWouldPassTheLimit_ThenTheTableIsSkipped", () => {
    const repo = setup();
    const gh = api({ pull: pullOf({ body: "x".repeat(65500) }) });
    expect(report({ env: envOf(repo.remote, changed()), gh })).toMatchObject({ table: "skipped" });
    expect(gh.patched).toBeUndefined();
  });

  it("GivenABadArtifact_WhenReported_ThenRefusedBeforeAnyCall", () => {
    const repo = setup();
    const gh = api();
    const bad = artifact({ after: { "a.png": "#!/bin/sh" } });
    expect(() => report({ env: envOf(repo.remote, bad), gh })).toThrow(/not a PNG/);
    expect(gh.calls).toEqual([]);
    expect(repo.tip()).toBeNull();
  });

  it("GivenBadInputs_WhenReported_ThenRefusedBeforeAnyCall", () => {
    const gh = api();
    const env = envOf("unused", "");
    expect(() => report({ env: { ...env, GH_REPO: "o/r;x" }, gh })).toThrow(/owner\/repo/);
    expect(() => report({ env: { ...env, PR: "7 --x" }, gh })).toThrow(/number/);
    expect(() => report({ env: { ...env, RENDERED_SHA: "abc" }, gh })).toThrow(/commit SHA/);
    expect(gh.calls).toEqual([]);
  });

  it("GivenARemoteThatCannotBeRead_WhenReported_ThenItSaysSo", () => {
    const gh = api();
    expect(() => report({ env: envOf(join(temp(), "none.git"), changed()), gh })).toThrow(
      /could not read the storage branch/,
    );
    expect(gh.patched).toBeUndefined();
  });
});

describe("findRun", () => {
  const PATH = ".github/workflows/ui-screenshots.yml";
  const runOf = (over = {}) => ({
    id: 99,
    path: PATH,
    head_sha: HEAD,
    head_branch: "agent/AI-1/run-1",
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    head_repository: { full_name: "o/r" },
    ...over,
  });
  function api({ pull = pullOf(), run = runOf(), runs = [run], artifacts = [], open = [pull] }) {
    const gh = (args) => {
      const path = args[1];
      gh.calls.push(path);
      if (path === "repos/o/r/pulls/7") return pull;
      if (path.startsWith("repos/o/r/pulls?")) return open;
      if (path === "repos/o/r/actions/runs/99") return run;
      if (path.startsWith("repos/o/r/actions/workflows/ui-screenshots.yml/runs?")) {
        return { workflow_runs: runs };
      }
      if (path.startsWith("repos/o/r/actions/runs/99/artifacts")) return { artifacts };
      throw new Error(`unexpected call: ${path}`);
    };
    gh.calls = [];
    return gh;
  }
  const IMAGES = [{ name: "screenshot-changes", expired: false }];
  const byRun = (over) => findRun({ env: { GH_REPO: "o/r", RUN_ID: "99" }, gh: api(over) });
  const byPr = (over) => findRun({ env: { GH_REPO: "o/r", PR: "7" }, gh: api(over) });

  it("GivenAFinishedRunWithChangedScreens_ThenItsPrHeadAndRunId", () => {
    const found = { pr: 7, headSha: HEAD, runId: "99" };
    expect(byRun({ artifacts: IMAGES })).toEqual(found);
    expect(byPr({ artifacts: IMAGES })).toEqual(found);
    // A failed functional check can still have compared screens.
    expect(byRun({ run: runOf({ conclusion: "failure" }), artifacts: IMAGES })).toEqual(found);
  });

  it("GivenARunStartedFromItsId_ThenThePrIsLookedUpByTheRunsBranchAndCommit", () => {
    const gh = api({ artifacts: IMAGES });
    findRun({ env: { GH_REPO: "o/r", RUN_ID: "99" }, gh });
    expect(gh.calls[1]).toBe("repos/o/r/pulls?state=open&head=o:agent%2FAI-1%2Frun-1&per_page=20");
  });

  it("GivenAPassedRunWithNoChangedScreens_ThenNoRunSoAnOldTableIsRemoved", () => {
    expect(byRun({})).toEqual({ pr: 7, headSha: HEAD, runId: null });
    expect(byPr({ artifacts: [{ name: "screenshot-changes", expired: true }] }).runId).toBeNull();
  });

  it("GivenAFailedRunThatComparedNothing_ThenSkipped", () => {
    expect(() => byRun({ run: runOf({ conclusion: "failure" }) })).toThrow(Skip);
    expect(() => byPr({ run: runOf({ conclusion: "cancelled" }) })).toThrow(/compared no screens/);
  });

  it("GivenARunOfAForkAnotherEventOrAnotherWorkflow_ThenSkipped", () => {
    for (const over of [
      { head_repository: { full_name: "evil/r" } },
      { event: "push" },
      { path: ".github/workflows/other.yml" },
      { head_branch: "a..b" },
    ]) {
      expect(() => byRun({ run: runOf(over), artifacts: IMAGES })).toThrow(Skip);
    }
    expect(() => byPr({ runs: [runOf({ event: "push" })], artifacts: IMAGES })).toThrow(
      /has not run/,
    );
    expect(() => byPr({ runs: [runOf({ head_sha: "c".repeat(40) })], artifacts: IMAGES })).toThrow(
      /has not run/,
    );
  });

  it("GivenNoOpenPrAtTheRunsCommit_ThenSkipped", () => {
    expect(() => byRun({ open: [], artifacts: IMAGES })).toThrow(/no open PR/);
    const moved = pullOf({ head: { ...pullOf().head, sha: "c".repeat(40) } });
    expect(() => byRun({ open: [moved], artifacts: IMAGES })).toThrow(Skip);
    expect(() => byRun({ open: null, artifacts: IMAGES })).toThrow(Skip);
    expect(() => byRun({ open: [pullOf(), pullOf({ number: 8 })], artifacts: IMAGES })).toThrow(
      /more than one open PR/,
    );
  });

  it("GivenARunStillRunning_ThenSkipped", () => {
    expect(() => byPr({ run: runOf({ status: "in_progress" }) })).toThrow(/still running/);
  });

  it("GivenAClosedPrOrBadInputs_ThenSkippedOrRefused", () => {
    expect(() => byPr({ pull: pullOf({ state: "closed" }) })).toThrow(Skip);
    const gh = api({});
    expect(() => findRun({ env: { GH_REPO: "o/r", PR: "x" }, gh })).toThrow(ReportError);
    expect(() => findRun({ env: { GH_REPO: "o/r", RUN_ID: "9;x" }, gh })).toThrow(ReportError);
    expect(() => findRun({ env: { GH_REPO: "bad", PR: "7" }, gh })).toThrow(/owner\/repo/);
    expect(() =>
      findRun({ env: { GH_REPO: "o/r", PR: "7", SCREENSHOTS_WORKFLOW: "../x.yml" }, gh }),
    ).toThrow(/not a file/);
    expect(gh.calls).toEqual([]);
  });
});
