import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_ATTACHMENTS,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  PR_ARTIFACT,
  ReportError,
  Skip,
  checkPull,
  findRun,
  fitAttachments,
  isSafeBranch,
  pickImages,
  pickScreens,
  publishArgs,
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

  it("GivenNoDescription_ThenAnEmptyBody", () => {
    expect(check(pullOf({ body: null }))).toMatchObject({ body: "" });
  });
});

describe("fitAttachments", () => {
  const screen = (i, isNew = false) => ({ name: `s${String(i).padStart(2, "0")}.png`, isNew });

  it("GivenChangedScreensPastTheAttachmentCap_ThenTheFirstOnesThatFit", () => {
    const screens = Array.from({ length: MAX_IMAGES }, (_, i) => screen(i));
    const shown = fitAttachments(screens.reverse());
    expect(shown).toHaveLength(MAX_ATTACHMENTS / 2);
    expect(shown[0].name).toBe("s00.png");
  });

  it("GivenNewScreens_ThenEachTakesOneAttachment", () => {
    const screens = Array.from({ length: MAX_IMAGES }, (_, i) => screen(i, true));
    expect(fitAttachments(screens)).toHaveLength(MAX_ATTACHMENTS);
    expect(fitAttachments([screen(1), screen(2, true)])).toHaveLength(2);
  });
});

describe("publishArgs", () => {
  it("GivenAPr_ThenOneArgumentPerValueTiedToTheHeadCommit", () => {
    expect(
      publishArgs({
        repo: "o/r",
        number: 7,
        headSha: HEAD,
        file: "/t/a.md",
        attachments: ["/t/x"],
      }),
    ).toEqual([
      "pr-artifact",
      "publish",
      "--repo",
      "o/r",
      "--pr",
      "7",
      "--name",
      PR_ARTIFACT,
      "--commit",
      HEAD,
      "--file",
      "/t/a.md",
      "--attach",
      "/t/x",
    ]);
  });
});

describe("report", () => {
  /** A failed `gh` command, as execFileSync throws it. */
  const failure = (stderr) => Object.assign(new Error("Command failed"), { stderr });

  /** A fake GitHub CLI over the PR; records the publish, the delete and the PATCH. */
  function api({ pull = pullOf(), moveAfter = Infinity, publishFails, deleteFails } = {}) {
    const calls = [];
    let reads = 0;
    const gh = (args, input) => {
      calls.push(args.join(" "));
      if (args[0] === "pr-artifact") {
        if (publishFails) throw failure(publishFails);
        const at = (flag) => args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
        gh.published = {
          args,
          markdown: readFileSync(at("--file")[0], "utf8"),
          attached: Object.fromEntries(
            at("--attach").map((p) => [basename(p), readFileSync(p).toString()]),
          ),
        };
        return "published";
      }
      if (args.includes("DELETE")) {
        gh.deleted = args.find((a) => a.startsWith("repos/"));
        if (deleteFails) throw failure(deleteFails);
        return null;
      }
      if (args.includes("PATCH")) {
        gh.patched = JSON.parse(input).body;
        return {};
      }
      if (args[1] === "repos/o/r/pulls/7") {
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
    ...(imagesDir ? { IMAGES_DIR: imagesDir } : {}),
    ...over,
  });
  const changed = () =>
    artifact({
      before: { "board.png": png("old") },
      after: { "board.png": png("new"), "inbox.png": png("n") },
    });

  it("GivenChangedScreens_WhenReported_ThenTheArtifactIsPublishedAtTheHeadWithEachImage", () => {
    const gh = api();
    const out = report({ env: envOf(changed()), gh });
    expect(out).toEqual({
      screens: 2,
      shown: 2,
      artifact: "published",
      link: "updated",
    });
    const { args, markdown, attached } = gh.published;
    expect(args.slice(args.indexOf("--commit"), args.indexOf("--commit") + 2)).toEqual([
      "--commit",
      HEAD,
    ]);
    expect(attached).toEqual({
      "before-board.png": png("old").toString(),
      "after-board.png": png("new").toString(),
      "after-inbox.png": png("n").toString(),
    });
    expect(markdown).toContain(
      "| `board.png` | ![before](before-board.png) | ![after](after-board.png) |",
    );
    expect(markdown).toContain("| `inbox.png` | new | ![after](after-inbox.png) |");
    expect(markdown).toContain("fails no check");
  });

  it("GivenChangedScreens_WhenReported_ThenTheDescriptionHoldsOneLinkLineAndNoTable", () => {
    const gh = api({ pull: pullOf({ body: `What changed: x\n\n${START}\n| a | b |\n${END}` }) });
    report({ env: envOf(changed()), gh });
    const section = gh.patched.slice(gh.patched.indexOf(START));
    expect(gh.patched.startsWith("What changed: x\n\n")).toBe(true);
    expect(section.split("\n")).toHaveLength(3);
    expect(section).toContain("2 changed screens");
    expect(section).toContain("https://github.com/o/r/pull/7/artifacts");
    expect(gh.patched).not.toContain("|");
    expect(gh.patched).not.toContain("raw.githubusercontent.com");
  });

  it("GivenMoreScreensThanFitInOnePublish_ThenTheFirstAreShownAndTheNoteSaysSo", () => {
    const many = Object.fromEntries(
      Array.from({ length: 30 }, (_, i) => [`s${String(i).padStart(2, "0")}.png`, png("x")]),
    );
    const gh = api();
    const out = report({ env: envOf(artifact({ before: many, after: many })), gh });
    expect(out).toMatchObject({ screens: 30, shown: 25 });
    expect(Object.keys(gh.published.attached)).toHaveLength(MAX_ATTACHMENTS);
    expect(gh.published.markdown).toContain("Only the first 25 of 30 are shown.");
    expect(gh.patched).toContain("30 changed screens");
  });

  it("GivenTheSameScreensAgain_WhenReported_ThenTheArtifactIsReplacedAndTheDescriptionLeft", () => {
    const dir = changed();
    const first = api();
    report({ env: envOf(dir), gh: first });
    const again = api({ pull: pullOf({ body: first.patched }) });
    expect(report({ env: envOf(dir), gh: again }).link).toBe("unchanged");
    expect(again.published).toBeDefined();
    expect(again.patched).toBeUndefined();
  });

  it("GivenNoChangedScreenAndAnOldLink_WhenReported_ThenTheArtifactAndTheLineAreRemoved", () => {
    const gh = api({ pull: pullOf({ body: `Note\n\n${START}\nold\n${END}` }) });
    expect(report({ env: envOf(""), gh })).toEqual({
      screens: 0,
      shown: 0,
      artifact: "deleted",
      link: "removed",
    });
    expect(gh.deleted).toBe(`repos/o/r/pulls/7/artifacts/${PR_ARTIFACT}`);
    expect(gh.patched).toBe("Note");
    expect(gh.published).toBeUndefined();
  });

  it("GivenNoChangedScreenAndNoArtifact_WhenReported_ThenNothingIsEdited", () => {
    const gh = api({ deleteFails: "gh: Not Found (HTTP 404)" });
    expect(report({ env: envOf(""), gh })).toMatchObject({ artifact: "none", link: "unchanged" });
    expect(gh.patched).toBeUndefined();
  });

  it("GivenADeleteThatFails_WhenReported_ThenItSaysSoAndLeavesTheDescription", () => {
    const gh = api({
      pull: pullOf({ body: `Note\n\n${START}\nold\n${END}` }),
      deleteFails: "gh: Resource not accessible by integration (HTTP 403)",
    });
    expect(() => report({ env: envOf(""), gh })).toThrow(/deleting the PR artifact failed: .*403/);
    expect(gh.patched).toBeUndefined();
  });

  it("GivenAPublishThatFails_WhenReported_ThenItSaysWhyAndLeavesTheDescription", () => {
    const missing = api({ publishFails: 'unknown command "pr-artifact" for "gh"' });
    expect(() => report({ env: envOf(changed()), gh: missing })).toThrow(/not installed/);
    expect(missing.patched).toBeUndefined();
    const refused = api({ publishFails: "\nHTTP 422: body too large\n" });
    expect(() => report({ env: envOf(changed()), gh: refused })).toThrow(
      /publishing the PR artifact failed: HTTP 422: body too large/,
    );
  });

  it("GivenAForkOrAPrThatMovedOn_WhenReported_ThenSkippedWithNothingPublished", () => {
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

  it("GivenADescriptionThatWouldPassTheLimit_ThenTheLinkIsSkipped", () => {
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

  it("GivenAnyReport_ThenNothingIsPushedToABranch", () => {
    const gh = api();
    report({ env: envOf(changed(), { STORAGE_BRANCH: "screenshots" }), gh });
    report({ env: envOf(""), gh });
    expect(gh.calls.filter((c) => /git|push|branches|contents/.test(c))).toEqual([]);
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
