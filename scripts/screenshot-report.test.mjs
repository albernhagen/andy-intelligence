import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_SCREENS,
  ReportError,
  Skip,
  checkPull,
  findRun,
  ghArtifacts,
  isOurReport,
  isSafeBranch,
  pickImages,
  pickScreens,
  report,
} from "./screenshot-report.mjs";
import { END, START, buildLink } from "./screenshot-table.mjs";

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

describe("report", () => {
  /** A fake GitHub API over the PR; records the PATCH. */
  function api({ pull = pullOf(), moveAfter = Infinity, patchFails = 0 } = {}) {
    const calls = [];
    let reads = 0;
    const gh = (args, input) => {
      calls.push(args.join(" "));
      const path = args.find((a) => a.startsWith("repos/"));
      if (args.includes("PATCH")) {
        if (patchFails-- > 0) throw new Error("HTTP 503");
        gh.patched = JSON.parse(input).body;
        return {};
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

  /** A fake artifacts client; records what was published (with the staged files) and deleted. */
  function artifactsFake({ number = 12, publishFails, removeFails, removed = "deleted" } = {}) {
    const fake = {
      published: [],
      removed: [],
      publish({ repo, pr, dir, file, commit, attach }) {
        if (publishFails) throw new Error(publishFails);
        fake.published.push({
          repo,
          pr,
          commit,
          attach,
          body: readFileSync(join(dir, file), "utf8"),
          bytes: attach.map((f) => readFileSync(join(dir, f), "utf8")),
        });
        return number;
      },
      remove({ repo, pr, number: n }) {
        if (removeFails) throw new Error(removeFails);
        fake.removed.push({ repo, pr, number: n });
        return removed;
      },
    };
    return fake;
  }

  const envOf = (imagesDir, over = {}) => ({
    GH_REPO: "o/r",
    PR: "7",
    RENDERED_SHA: HEAD,
    RUN_URL: "https://github.com/o/r/actions/runs/42",
    ...(imagesDir ? { IMAGES_DIR: imagesDir } : {}),
    ...over,
  });
  const changed = () =>
    artifact({
      before: { "board.png": png("old") },
      after: { "board.png": png("new"), "inbox.png": png("n") },
    });
  const withLink = (number = 12) =>
    pullOf({
      body: `What changed: x\n\n${buildLink({ owner: "o", repo: "r", pr: 7, sha: HEAD, number, count: 1 })}`,
    });

  it("GivenChangedScreens_WhenReported_ThenTheArtifactIsPublishedAtTheRenderedCommitAndOneLineWritten", () => {
    const gh = api();
    const artifacts = artifactsFake();
    const out = report({ env: envOf(changed()), gh, artifacts });
    expect(out).toEqual({ screens: 2, artifact: 12, link: "updated" });
    const [published] = artifacts.published;
    expect(published).toMatchObject({ repo: "o/r", pr: 7, commit: HEAD });
    expect(published.attach).toEqual(["before-board.png", "after-board.png", "after-inbox.png"]);
    expect(published.bytes[0]).toContain("old");
    expect(published.bytes[1]).toContain("new");
    expect(published.body).toContain(
      "| `board.png` | ![before](before-board.png) | ![after](after-board.png) |",
    );
    expect(published.body).toContain("| `inbox.png` | new | ![after](after-inbox.png) |");
    expect(gh.patched).toContain("What changed: x");
    expect(gh.patched).toContain("[Artifacts tab](https://github.com/o/r/pull/7/artifacts)");
    expect(gh.patched).toContain("<!-- before-after:artifact 12 -->");
    expect(gh.patched).not.toContain("![");
    expect(gh.calls.join("\n")).not.toMatch(/git|branches|contents/);
  });

  it("GivenAnOldTableInTheDescription_WhenReported_ThenTheLineReplacesIt", () => {
    const old = `${START}\n## Before and after\n| a | ![x](https://raw.githubusercontent.com/o/r/s/p.png) |\n${END}`;
    const gh = api({ pull: pullOf({ body: `Top\n\n${old}` }) });
    report({ env: envOf(changed()), gh, artifacts: artifactsFake() });
    expect(gh.patched).not.toContain("raw.githubusercontent.com");
    expect(gh.patched.match(new RegExp(START, "g"))).toHaveLength(1);
  });

  it("GivenMoreScreensThanOneReportHolds_ThenTheFirstOnesAndANote", () => {
    const after = {};
    for (let i = 0; i < MAX_SCREENS + 3; i++)
      after[`s${String(i).padStart(2, "0")}.png`] = png("n");
    const artifacts = artifactsFake();
    const out = report({ env: envOf(artifact({ after })), gh: api(), artifacts });
    expect(out.screens).toBe(MAX_SCREENS + 3);
    expect(artifacts.published[0].attach).toHaveLength(MAX_SCREENS);
    expect(artifacts.published[0].body).toContain("3 more changed screen(s) are not shown");
  });

  it("GivenTheSameLinkAlready_WhenReported_ThenTheDescriptionIsNotEdited", () => {
    const pull = withLink(12);
    // The line the first publish of these two screens wrote.
    pull.body = pull.body.replace("1 screen looks", "2 screens look");
    const gh = api({ pull });
    const out = report({ env: envOf(changed()), gh, artifacts: artifactsFake({ number: 12 }) });
    expect(out).toMatchObject({ link: "unchanged" });
    expect(gh.patched).toBeUndefined();
  });

  it("GivenAPublishGitHubRefuses_WhenReported_ThenAWarningAndALineLinkingTheRun", () => {
    const gh = api();
    const out = report({
      env: envOf(changed()),
      gh,
      artifacts: artifactsFake({
        publishFails: "HTTP 503: Artifact storage is temporarily unavailable",
      }),
    });
    expect(out).toMatchObject({ artifact: null, link: "updated" });
    expect(out.warning).toMatch(/not published: HTTP 503/);
    expect(gh.patched).toContain(
      "could not be published; see [the report run](https://github.com/o/r/actions/runs/42)",
    );
  });

  it("GivenNoChangedScreenAndAnEarlierArtifact_WhenReported_ThenItIsDeletedAndTheLineRemoved", () => {
    const gh = api({ pull: withLink(9) });
    const artifacts = artifactsFake();
    expect(report({ env: envOf(""), gh, artifacts })).toEqual({
      screens: 0,
      artifact: null,
      link: "removed",
    });
    expect(artifacts.removed).toEqual([{ repo: "o/r", pr: 7, number: 9 }]);
    expect(gh.patched).toBe("What changed: x");
  });

  it("GivenTheDescriptionNamesAnArtifactThatIsNotTheReport_ThenAWarningAndTheLineRemoved", () => {
    const gh = api({ pull: withLink(9) });
    const out = report({ env: envOf(""), gh, artifacts: artifactsFake({ removed: "not ours" }) });
    expect(out).toMatchObject({
      link: "removed",
      warning: expect.stringMatching(/not this report/),
    });
  });

  it("GivenAFailedPublishAfterAnEarlierOne_ThenTheEarlierNumberIsKeptForALaterDelete", () => {
    const gh = api({ pull: withLink(9) });
    report({ env: envOf(changed()), gh, artifacts: artifactsFake({ publishFails: "HTTP 503" }) });
    expect(gh.patched).toContain("could not be published");
    expect(gh.patched).toContain("<!-- before-after:artifact 9 -->");
  });

  it("GivenTheDescriptionEditFailsOnce_ThenItIsTriedAgain", () => {
    const gh = api({ patchFails: 1 });
    const artifacts = artifactsFake();
    expect(report({ env: envOf(changed()), gh, artifacts })).toMatchObject({ link: "updated" });
    expect(artifacts.removed).toEqual([]);
  });

  it("GivenTheDescriptionEditKeepsFailing_ThenTheNewArtifactIsDeletedAndAWarning", () => {
    const gh = api({ patchFails: 3 });
    const artifacts = artifactsFake({ number: 12 });
    const out = report({ env: envOf(changed()), gh, artifacts });
    expect(out).toMatchObject({ link: "skipped", artifact: 12 });
    expect(out.warning).toMatch(/could not be edited.*artifact 12 deleted/);
    expect(artifacts.removed).toEqual([{ repo: "o/r", pr: 7, number: 12 }]);
  });

  it("GivenADeleteGitHubRefuses_WhenReported_ThenAWarningAndTheLineKeptForTheNextTry", () => {
    const gh = api({ pull: withLink(9) });
    const out = report({
      env: envOf(""),
      gh,
      artifacts: artifactsFake({ removeFails: "HTTP 503" }),
    });
    expect(out).toMatchObject({
      link: "unchanged",
      warning: "artifact 9 was not deleted: HTTP 503",
    });
    expect(gh.patched).toBeUndefined();
  });

  it("GivenNoChangedScreenAndNoLink_WhenReported_ThenNothingIsCalledOrEdited", () => {
    const gh = api();
    const artifacts = artifactsFake();
    expect(report({ env: envOf(""), gh, artifacts })).toMatchObject({ link: "unchanged" });
    expect(artifacts.removed).toEqual([]);
    expect(gh.patched).toBeUndefined();
  });

  it("GivenAForkOrAPrThatMovedOn_WhenReported_ThenSkippedWithNothingPublished", () => {
    const fork = { ...pullOf().head, repo: { full_name: "evil/r" } };
    const moved = { ...pullOf().head, sha: "c".repeat(40) };
    for (const pull of [pullOf({ head: fork }), pullOf({ head: moved })]) {
      const artifacts = artifactsFake();
      expect(() => report({ env: envOf(changed()), gh: api({ pull }), artifacts })).toThrow(Skip);
      expect(artifacts.published).toEqual([]);
    }
  });

  it("GivenThePrMovedOnWhileTheReportWasPublished_ThenTheDescriptionIsNotEdited", () => {
    const gh = api({ moveAfter: 1 });
    expect(() => report({ env: envOf(changed()), gh, artifacts: artifactsFake() })).toThrow(
      /moved on/,
    );
    expect(gh.patched).toBeUndefined();
  });

  it("GivenADescriptionThatWouldPassTheLimit_ThenTheLineIsSkipped", () => {
    const gh = api({ pull: pullOf({ body: "x".repeat(65500) }) });
    expect(report({ env: envOf(changed()), gh, artifacts: artifactsFake() })).toMatchObject({
      link: "skipped",
    });
    expect(gh.patched).toBeUndefined();
  });

  it("GivenABadArtifact_WhenReported_ThenRefusedBeforeAnyCall", () => {
    const gh = api();
    const artifacts = artifactsFake();
    const bad = artifact({ after: { "a.png": "#!/bin/sh" } });
    expect(() => report({ env: envOf(bad), gh, artifacts })).toThrow(/not a PNG/);
    expect(gh.calls).toEqual([]);
    expect(artifacts.published).toEqual([]);
  });

  it("GivenBadInputs_WhenReported_ThenRefusedBeforeAnyCall", () => {
    const gh = api();
    const env = envOf("");
    const artifacts = artifactsFake();
    expect(() => report({ env: { ...env, GH_REPO: "o/r;x" }, gh, artifacts })).toThrow(
      /owner\/repo/,
    );
    expect(() => report({ env: { ...env, PR: "7 --x" }, gh, artifacts })).toThrow(/number/);
    expect(() => report({ env: { ...env, RENDERED_SHA: "abc" }, gh, artifacts })).toThrow(
      /commit SHA/,
    );
    expect(gh.calls).toEqual([]);
  });
});

describe("ghArtifacts", () => {
  /** A fake `gh`: answers by the first matching rule; records each call. */
  const runner = (answer) => {
    const calls = [];
    const run = (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts?.cwd });
      return answer(args);
    };
    run.calls = calls;
    return run;
  };
  const ours = JSON.stringify({
    name: "before-and-after",
    creator: { login: "github-actions[bot]" },
  });
  const failure = (stderr) => Object.assign(new Error("exit 1"), { stderr });

  it("GivenAPublish_ThenTheExtensionGetsTheFileNameCommitAndImagesAndItsNumberIsRead", () => {
    const run = runner(() => "created\t12\tbefore-and-after\treport.md\t\n");
    const number = ghArtifacts(run).publish({
      repo: "o/r",
      pr: 7,
      dir: "/tmp/x",
      file: "report.md",
      commit: HEAD,
      attach: ["before-a.png", "after-a.png"],
    });
    expect(number).toBe(12);
    expect(run.calls[0]).toEqual({
      cmd: "gh",
      args: [
        "pr-artifact",
        "publish",
        "7",
        "report.md#before-and-after",
        "--repo",
        "o/r",
        "--commit",
        HEAD,
        "--attach",
        "before-a.png",
        "--attach",
        "after-a.png",
      ],
      cwd: "/tmp/x",
    });
  });

  it("GivenAFailedPublishLine_ThenItThrows", () => {
    const run = runner(() => "failed\t\tbefore-and-after\treport.md\tHTTP 503\n");
    const call = () =>
      ghArtifacts(run).publish({
        repo: "o/r",
        pr: 7,
        dir: "/",
        file: "r.md",
        commit: HEAD,
        attach: [],
      });
    expect(call).toThrow(/unexpected publish output/);
  });

  it("GivenOurArtifact_WhenRemoved_ThenReadThenDeletedByNumber", () => {
    const run = runner((args) => (args.includes("DELETE") ? "" : ours));
    expect(ghArtifacts(run).remove({ repo: "o/r", pr: 7, number: 9 })).toBe("deleted");
    expect(run.calls.map((c) => c.args.join(" "))).toEqual([
      "api repos/o/r/pulls/7/artifacts/9",
      "api -X DELETE repos/o/r/pulls/7/artifacts/9",
    ]);
  });

  it("GivenSomeoneElsesArtifact_WhenRemoved_ThenNotDeleted", () => {
    const run = runner(() => JSON.stringify({ name: "coverage", creator: { login: "x" } }));
    expect(ghArtifacts(run).remove({ repo: "o/r", pr: 7, number: 9 })).toBe("not ours");
    expect(run.calls).toHaveLength(1);
  });

  it("GivenAGoneArtifactOrAnotherError_WhenRemoved_ThenMissingOrItThrows", () => {
    const gone = runner(() => {
      throw failure("gh: Not Found (HTTP 404)");
    });
    expect(ghArtifacts(gone).remove({ repo: "o/r", pr: 7, number: 9 })).toBe("missing");
    const down = runner(() => {
      throw failure("gh: unavailable (HTTP 503)");
    });
    expect(() => ghArtifacts(down).remove({ repo: "o/r", pr: 7, number: 9 })).toThrow(/HTTP 503/);
  });
});

describe("isOurReport", () => {
  it("GivenTheReportsNameAndTheActionsBot_ThenOurs", () => {
    const creator = { login: "github-actions[bot]" };
    expect(isOurReport({ name: "before-and-after", creator })).toBe(true);
    expect(isOurReport({ name: "coverage", creator })).toBe(false);
    expect(isOurReport({ name: "before-and-after", creator: { login: "someone" } })).toBe(false);
    expect(isOurReport(null)).toBe(false);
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
