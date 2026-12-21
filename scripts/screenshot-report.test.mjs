import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_ARTIFACT_BYTES,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  ReportError,
  Skip,
  artifactUrl,
  checkPull,
  findRun,
  isSafeBranch,
  loadScreens,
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
    expect(check(pullOf())).toEqual({ number: 7, headSha: HEAD, body: "What changed: x" });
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

  it("GivenNoBody_ThenAnEmptyOne", () => {
    expect(check(pullOf({ body: null }))).toMatchObject({ body: "" });
  });
});

describe("loadScreens", () => {
  it("GivenScreens_WhenLoaded_ThenEachImageSortedAndNoneLeft", () => {
    const dir = artifact({
      before: { "b.png": png("old") },
      after: { "b.png": png("new"), "a.png": png("n") },
    });
    const out = loadScreens(dir, pickScreens(dir));
    expect(out.left).toBe(0);
    expect(out.shown.map((s) => s.name)).toEqual(["a.png", "b.png"]);
    expect(out.shown[0].before).toBeNull();
    expect(out.shown[1].before.equals(png("old"))).toBe(true);
    expect(out.shown[1].after.equals(png("new"))).toBe(true);
  });

  it("GivenImagesPastTheArtifactCap_WhenLoaded_ThenTheRestAreLeftOut", () => {
    // Each image is just under 4 MB, so about 6 MB each in base64: three fit in 20 MB.
    const big = Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024 - 100)]);
    const after = Object.fromEntries(["a", "b", "c", "d", "e"].map((n) => [`${n}.png`, big]));
    const dir = artifact({ after });
    const out = loadScreens(dir, pickScreens(dir));
    expect(out.shown.length).toBe(Math.floor(MAX_ARTIFACT_BYTES / ((big.length * 4) / 3 + 1024)));
    expect(out.shown.length + out.left).toBe(5);
    expect(out.left).toBeGreaterThan(0);
  });

  it("GivenAFileReplacedAfterTheCheck_WhenLoaded_ThenItRefuses", () => {
    const dir = artifact({ after: { "a.png": png("n") } });
    const screens = pickScreens(dir);
    writeFileSync(join(dir, "after", "a.png"), "#!/bin/sh");
    expect(() => loadScreens(dir, screens)).toThrow(/changed after it was checked/);
  });
});

describe("artifactUrl", () => {
  it("GivenThisPrsUrl_ThenKept_ElseTheTabsPath", () => {
    const tab = "https://github.com/o/r/pull/7/artifacts";
    expect(artifactUrl({ html_url: `${tab}/12` }, "o/r", 7)).toBe(`${tab}/12`);
    expect(artifactUrl({ html_url: "https://evil.example/o/r/pull/7/x" }, "o/r", 7)).toBe(tab);
    expect(artifactUrl({ html_url: `${tab}) [x](https://evil.example` }, "o/r", 7)).toBe(tab);
    expect(artifactUrl(null, "o/r", 7)).toBe(tab);
  });
});

describe("report", () => {
  const ARTIFACT_PATH = "repos/o/r/pulls/7/artifacts/before-and-after";

  /** A fake GitHub API over the PR and its pull request artifact; records the writes. */
  function api({ pull = pullOf(), moveAfter = Infinity, deleteFails = null } = {}) {
    const calls = [];
    let reads = 0;
    const gh = (args, input) => {
      calls.push(args.join(" "));
      const path = args.find((a) => a.startsWith("repos/"));
      if (args.includes("PATCH")) {
        gh.patched = JSON.parse(input).body;
        return {};
      }
      if (args.includes("PUT") && path === ARTIFACT_PATH) {
        gh.published = JSON.parse(input);
        return { html_url: "https://github.com/o/r/pull/7/artifacts/3" };
      }
      if (args.includes("DELETE") && path === ARTIFACT_PATH) {
        gh.deleted = true;
        if (deleteFails) throw deleteFails;
        return null;
      }
      if (path === "repos/o/r/pulls/7") {
        reads++;
        return reads > moveAfter ? pullOf({ head: { ...pull.head, sha: "c".repeat(40) } }) : pull;
      }
      throw new Error(`unexpected call: ${args.join(" ")}`);
    };
    gh.calls = calls;
    return gh;
  }

  const envOf = (imagesDir, over = {}) => ({
    GH_REPO: "o/r",
    PR: "7",
    RENDERED_SHA: HEAD,
    // Set by the action today; ignored: nothing is pushed (ADR-0391).
    STORAGE_BRANCH: "screenshots",
    ...(imagesDir ? { IMAGES_DIR: imagesDir } : {}),
    ...over,
  });
  const changed = () =>
    artifact({
      before: { "board.png": png("old") },
      after: { "board.png": png("new"), "inbox.png": png("n") },
    });

  it("GivenChangedScreens_WhenReported_ThenTheArtifactIsPublishedOnTheHeadAndTheDescriptionLinksIt", () => {
    const gh = api();
    expect(report({ env: envOf(changed()), gh })).toEqual({
      screens: 2,
      shown: 2,
      artifact: "published",
      link: "updated",
    });
    expect(gh.published).toMatchObject({
      type: "embedded_html",
      title: "Before and after",
      commit_oid: HEAD,
    });
    const html = gh.published.body;
    expect(html).toContain(`src="data:image/png;base64,${png("old").toString("base64")}"`);
    expect(html).toContain(`src="data:image/png;base64,${png("new").toString("base64")}"`);
    expect(html).toContain("<td><code>inbox.png</code></td><td>new</td>");
    expect(html).toContain("fails no check");
    expect(gh.patched).toBe(
      `What changed: x\n\n${START}\n**Before and after:** 2 changed screens at bbbbbbb, on this PR's [Artifacts tab](https://github.com/o/r/pull/7/artifacts/3) (a GitHub preview: turn it on under Feature preview to see the tab). Information only: it fails no check.\n${END}`,
    );
    expect(gh.patched).not.toContain("raw.githubusercontent.com");
  });

  it("GivenAnyReport_ThenNothingIsPushedOrReadFromABranch", () => {
    for (const dir of [changed(), ""]) {
      const gh = api();
      report({ env: envOf(dir), gh });
      expect(gh.calls.filter((c) => /branches|git\/|contents\//.test(c))).toEqual([]);
    }
  });

  it("GivenAnOldTableFromTheStorageBranch_WhenReported_ThenTheLineReplacesIt", () => {
    const old = `Note\n\n${START}\n## Before and after\n| a | ![b](https://raw.githubusercontent.com/o/r/x/y.png) |\n${END}`;
    const gh = api({ pull: pullOf({ body: old }) });
    report({ env: envOf(changed()), gh });
    expect(gh.patched.startsWith(`Note\n\n${START}\n**Before and after:**`)).toBe(true);
    expect(gh.patched).not.toContain("raw.githubusercontent.com");
  });

  it("GivenTheSameScreensAgain_WhenReported_ThenTheArtifactIsRepublishedAndTheDescriptionLeft", () => {
    const dir = changed();
    const first = api();
    report({ env: envOf(dir), gh: first });
    const again = api({ pull: pullOf({ body: first.patched }) });
    expect(report({ env: envOf(dir), gh: again })).toMatchObject({ link: "unchanged" });
    expect(again.published).toBeDefined();
    expect(again.patched).toBeUndefined();
  });

  it("GivenNoChangedScreenAndAnOldLine_WhenReported_ThenTheArtifactAndTheLineAreDeleted", () => {
    const gh = api({ pull: pullOf({ body: `Note\n\n${START}\nold\n${END}` }) });
    expect(report({ env: envOf(""), gh })).toEqual({
      screens: 0,
      shown: 0,
      artifact: "deleted",
      link: "removed",
    });
    expect(gh.deleted).toBe(true);
    expect(gh.published).toBeUndefined();
    expect(gh.patched).toBe("Note");
  });

  it("GivenNoChangedScreenAndNoArtifact_WhenReported_ThenThe404IsFineAndNothingIsEdited", () => {
    const missing = Object.assign(new Error("Command failed: gh api"), {
      stderr: "gh: Not Found (HTTP 404)",
    });
    const gh = api({ deleteFails: missing });
    expect(report({ env: envOf(""), gh })).toMatchObject({
      artifact: "deleted",
      link: "unchanged",
    });
    expect(gh.patched).toBeUndefined();
  });

  it("GivenADeleteThatFailsOtherwise_WhenReported_ThenItThrowsAndNothingIsEdited", () => {
    const gh = api({
      pull: pullOf({ body: `Note\n\n${START}\nold\n${END}` }),
      deleteFails: Object.assign(new Error("Command failed"), { stderr: "HTTP 500" }),
    });
    expect(() => report({ env: envOf(""), gh })).toThrow(/Command failed/);
    expect(gh.patched).toBeUndefined();
  });

  it("GivenAPrivateRepo_WhenReported_ThenTheArtifactIsStillPublished", () => {
    const base = { ...pullOf().base, repo: { default_branch: "main", private: true } };
    const gh = api({ pull: pullOf({ base }) });
    expect(report({ env: envOf(changed()), gh })).toMatchObject({ artifact: "published" });
  });

  it("GivenAForkOrAPrThatMovedOn_WhenReported_ThenSkippedWithNothingWritten", () => {
    const fork = { ...pullOf().head, repo: { full_name: "evil/r" } };
    const moved = { ...pullOf().head, sha: "c".repeat(40) };
    for (const pull of [pullOf({ head: fork }), pullOf({ head: moved })]) {
      const gh = api({ pull });
      expect(() => report({ env: envOf(changed()), gh })).toThrow(Skip);
      expect(gh.published).toBeUndefined();
      expect(gh.patched).toBeUndefined();
    }
  });

  it("GivenThePrMovedOnWhileTheArtifactWasPublished_ThenTheDescriptionIsNotEdited", () => {
    const gh = api({ moveAfter: 1 });
    expect(() => report({ env: envOf(changed()), gh })).toThrow(/moved on/);
    expect(gh.patched).toBeUndefined();
  });

  it("GivenADescriptionThatWouldPassTheLimit_ThenTheLineIsSkipped", () => {
    const gh = api({ pull: pullOf({ body: "x".repeat(65500) }) });
    expect(report({ env: envOf(changed()), gh })).toMatchObject({ link: "skipped" });
    expect(gh.patched).toBeUndefined();
  });

  it("GivenABadArtifact_WhenReported_ThenRefusedBeforeAnyCall", () => {
    const gh = api();
    const bad = artifact({ after: { "a.png": "#!/bin/sh" } });
    expect(() => report({ env: envOf(bad), gh })).toThrow(/not a PNG/);
    expect(gh.calls).toEqual([]);
  });

  it("GivenBadInputs_WhenReported_ThenRefusedBeforeAnyCall", () => {
    const gh = api();
    const env = envOf("");
    expect(() => report({ env: { ...env, GH_REPO: "o/r;x" }, gh })).toThrow(/owner\/repo/);
    expect(() => report({ env: { ...env, PR: "7 --x" }, gh })).toThrow(/number/);
    expect(() => report({ env: { ...env, RENDERED_SHA: "abc" }, gh })).toThrow(/commit SHA/);
    expect(gh.calls).toEqual([]);
  });

  it("GivenMoreScreensThanFit_WhenReported_ThenTheArtifactSaysHowManyWereLeftOut", () => {
    const big = Buffer.concat([PNG, Buffer.alloc(4 * 1024 * 1024 - 100)]);
    const after = Object.fromEntries(["a", "b", "c", "d", "e"].map((n) => [`${n}.png`, big]));
    const gh = api();
    const out = report({ env: envOf(artifact({ after })), gh });
    expect(out.screens).toBe(5);
    expect(out.shown).toBeLessThan(5);
    // A plain boolean: a failed toContain would print megabytes of base64.
    expect(gh.published.body.includes(`${5 - out.shown} more did not fit the artifact`)).toBe(true);
    expect(gh.patched).toContain("5 changed screens");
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
