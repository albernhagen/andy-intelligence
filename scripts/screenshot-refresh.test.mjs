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
  RefreshError,
  checkPull,
  filesOfCompare,
  findRun,
  isSafeBranch,
  pickImages,
  refresh,
} from "./screenshot-refresh.mjs";
import { END, START } from "./screenshot-table.mjs";

const DIR = "apps/web/e2e/__screenshots__";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (text) => Buffer.concat([PNG, Buffer.from(text)]);
const temp = () => mkdtempSync(join(tmpdir(), "refresh-test-"));

describe("pickImages", () => {
  const dirWith = (files) => {
    const dir = temp();
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
    return dir;
  };

  it("GivenPngFiles_WhenPicked_ThenTheirNamesSorted", () => {
    expect(pickImages(dirWith({ "b.png": png("b"), "a-390.png": png("a") }))).toEqual([
      "a-390.png",
      "b.png",
    ]);
  });

  it("GivenNoFolderOrNoFiles_WhenPicked_ThenItRefuses", () => {
    expect(() => pickImages(join(temp(), "missing"))).toThrow(RefreshError);
    expect(() => pickImages(temp())).toThrow(/no screenshots/);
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
    expect(() => pickImages(dirWith(many))).toThrow(/files rendered; the cap is/);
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
  state: "open",
  body: "What changed: x",
  head: { sha: HEAD, ref: "agent/AI-1/run-1", repo: { full_name: "o/r" } },
  base: { sha: "a".repeat(40), ref: "main", repo: { default_branch: "main", private: false } },
  ...over,
});

describe("checkPull", () => {
  const check = (pull) => checkPull(pull, { repo: "O/r", renderedSha: HEAD });

  it("GivenAnOpenSameRepoPrAtTheRenderedHead_ThenItsBranchesAndBody", () => {
    expect(check(pullOf())).toEqual({
      headSha: HEAD,
      headRef: "agent/AI-1/run-1",
      baseRef: "main",
      isPrivate: false,
      body: "What changed: x",
    });
  });

  it("GivenAClosedPr_ThenRefused", () => {
    expect(() => check(pullOf({ state: "closed" }))).toThrow(/not open/);
  });

  it("GivenAForkPr_ThenRefused", () => {
    const head = { ...pullOf().head, repo: { full_name: "evil/r" } };
    expect(() => check(pullOf({ head }))).toThrow(/fork/);
    expect(() => check(pullOf({ head: { ...head, repo: null } }))).toThrow(/fork/);
  });

  it("GivenTheBranchMovedSinceTheRender_ThenRefused", () => {
    const head = { ...pullOf().head, sha: "c".repeat(40) };
    expect(() => check(pullOf({ head }))).toThrow(/moved since the refresh started/);
  });

  it("GivenAnUnsafeBranchNameOrTheDefaultBranch_ThenRefused", () => {
    expect(() => check(pullOf({ head: { ...pullOf().head, ref: "a..b" } }))).toThrow(/branch name/);
    expect(() => check(pullOf({ head: { ...pullOf().head, ref: "main" } }))).toThrow(
      /default branch/,
    );
  });

  it("GivenNoPrivacyFlag_ThenTreatedAsPrivate", () => {
    const base = { ...pullOf().base, repo: { default_branch: "main" } };
    expect(check(pullOf({ base, body: null }))).toMatchObject({ isPrivate: true, body: "" });
  });
});

describe("filesOfCompare", () => {
  it("GivenGitHubStatuses_ThenTheTablesStatuses", () => {
    expect(
      filesOfCompare([
        { filename: "a.png", status: "added" },
        { filename: "b.png", status: "modified" },
        { filename: "c.png", status: "removed" },
        { filename: "e.png", previous_filename: "d.png", status: "renamed" },
        { filename: "f.png", status: "changed" },
        { status: "added" },
      ]),
    ).toEqual([
      { path: "a.png", status: "added" },
      { path: "b.png", status: "modified" },
      { path: "c.png", status: "removed" },
      { path: "d.png", status: "removed" },
      { path: "e.png", status: "added" },
      { path: "f.png", status: "modified" },
    ]);
    expect(filesOfCompare(undefined)).toEqual([]);
  });
});

describe("refresh", () => {
  /** A bare "GitHub" repo with main and a PR branch holding one stored screenshot. */
  function setup({
    onMain = { "board.png": png("base") },
    stored = { "board.png": png("old") },
    extra,
  } = {}) {
    const root = temp();
    const remote = join(root, "remote.git");
    const seed = join(root, "seed");
    const run = (cwd, ...args) =>
      execFileSync("git", args, { cwd, encoding: "utf8", env: cleanGitEnv() }).trim();
    mkdirSync(seed);
    run(root, "init", "-q", "--bare", "-b", "main", remote);
    // Fetching a commit by SHA, as the script does against GitHub.
    run(remote, "config", "uploadpack.allowAnySHA1InWant", "true");
    run(seed, "init", "-q", "-b", "main");
    run(seed, "config", "user.name", "t");
    run(seed, "config", "user.email", "t@example.com");
    const store = (files) => {
      if (Object.keys(files).length > 0) mkdirSync(join(seed, DIR), { recursive: true });
      for (const [name, data] of Object.entries(files)) writeFileSync(join(seed, DIR, name), data);
    };
    writeFileSync(join(seed, "README.md"), "base");
    store(onMain);
    run(seed, "add", "-A");
    run(seed, "commit", "-q", "-m", "base");
    const base = run(seed, "rev-parse", "HEAD");
    run(seed, "checkout", "-q", "-b", "agent/AI-1/run-1");
    store(stored);
    writeFileSync(join(seed, "app.ts"), "code the publish job must not check out");
    extra?.(seed);
    run(seed, "add", "-A");
    run(seed, "commit", "-q", "-m", "ui");
    const head = run(seed, "rev-parse", "HEAD");
    run(seed, "push", "-q", remote, "main", "agent/AI-1/run-1");

    const images = join(root, "images");
    mkdirSync(images);
    const calls = [];
    const isProtected = { value: false };
    const pull = pullOf({
      head: { sha: head, ref: "agent/AI-1/run-1", repo: { full_name: "o/r" } },
      base: { sha: base, ref: "main", repo: { default_branch: "main", private: false } },
    });
    const gh = (args, input) => {
      calls.push({ args, input });
      const path = args.find((a) => a.startsWith("repos/") || a.startsWith("users/"));
      if (args.includes("PATCH")) return {};
      if (path.startsWith("users/")) return { id: 42 };
      if (path.includes("/branches/")) return { protected: isProtected.value };
      if (path.includes("/compare/")) {
        const to = path.split("...")[1].split("?")[0];
        const names = run(remote, "diff", "--name-status", base, to).split("\n").filter(Boolean);
        return {
          merge_base_commit: { sha: base },
          files: names.map((l) => {
            const [code, filename] = l.split("\t");
            return { filename, status: code === "A" ? "added" : "modified" };
          }),
        };
      }
      return pull;
    };
    const env = {
      GH_REPO: "o/r",
      GH_TOKEN: "unused",
      PR: "7",
      RENDERED_SHA: head,
      IMAGES_DIR: images,
      ACTOR: "andy-app[bot]",
      REMOTE_URL: remote,
    };
    const branchHead = () => run(remote, "rev-parse", "refs/heads/agent/AI-1/run-1");
    const log = (format) => run(remote, "log", "-1", `--format=${format}`, branchHead());
    const tree = () => run(remote, "ls-tree", "-r", "--name-only", branchHead()).split("\n");
    return {
      env,
      gh,
      calls,
      images,
      pull,
      isProtected,
      head,
      base,
      branchHead,
      log,
      tree,
      remote,
      run,
    };
  }

  it("GivenAChangedAndANewImage_WhenRefreshed_ThenOneCommitOnThePrBranchAndTheTableInTheDescription", () => {
    const t = setup();
    writeFileSync(join(t.images, "board.png"), png("new"));
    writeFileSync(join(t.images, "inbox.png"), png("added"));

    const result = refresh({ env: t.env, gh: t.gh });

    expect(result.changed).toEqual([`${DIR}/board.png`, `${DIR}/inbox.png`]);
    expect(result.sha).toBe(t.branchHead());
    expect(result.table).toBe("updated");
    expect(t.log("%P")).toBe(t.head);
    expect(t.log("%an <%ae>")).toBe("andy-app[bot] <42+andy-app[bot]@users.noreply.github.com>");
    expect(t.log("%s")).toBe("Screenshots: refresh 2 stored images");
    // The commit keeps every other file of the PR head.
    expect(t.tree()).toEqual(["README.md", "app.ts", `${DIR}/board.png`, `${DIR}/inbox.png`]);
    const patch = t.calls.find((c) => c.args.includes("PATCH"));
    expect(patch.args).toContain("repos/o/r/pulls/7");
    const body = JSON.parse(patch.input).body;
    expect(body.startsWith("What changed: x\n\n" + START)).toBe(true);
    expect(body).toContain(
      `| \`${DIR}/board.png\` | ![before](https://raw.githubusercontent.com/o/r/${t.base}/${DIR}/board.png) | ![after](https://raw.githubusercontent.com/o/r/${result.sha}/${DIR}/board.png) |`,
    );
    expect(body).toContain(`| \`${DIR}/inbox.png\` | new | ![after](`);
    expect(body.endsWith(END)).toBe(true);
  });

  it("GivenTheSameImages_WhenRefreshed_ThenNoCommitAndTheTableStillWritten", () => {
    const t = setup();
    writeFileSync(join(t.images, "board.png"), png("old"));

    const result = refresh({ env: t.env, gh: t.gh });

    expect(result).toMatchObject({ sha: t.head, changed: [], table: "updated" });
    expect(t.branchHead()).toBe(t.head);
  });

  it("GivenATableAlreadyAtTheHead_WhenRefreshed_ThenTheDescriptionIsNotEdited", () => {
    const t = setup();
    writeFileSync(join(t.images, "board.png"), png("old"));
    refresh({ env: t.env, gh: t.gh });
    t.pull.body = JSON.parse(t.calls.find((c) => c.args.includes("PATCH")).input).body;
    t.calls.length = 0;

    expect(refresh({ env: t.env, gh: t.gh }).table).toBe("unchanged");
    expect(t.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
  });

  it("GivenNoImages_WhenRefreshed_ThenOnlyTheTableIsWritten", () => {
    const t = setup();

    const result = refresh({ env: { ...t.env, IMAGES_DIR: "" }, gh: t.gh });

    expect(result).toMatchObject({ sha: t.head, changed: [], table: "updated" });
    expect(t.branchHead()).toBe(t.head);
    expect(t.calls.some((c) => c.args.some((a) => a.includes("/branches/")))).toBe(false);
  });

  it("GivenAProtectedPrBranch_WhenRefreshed_ThenNothingIsPushed", () => {
    const t = setup();
    t.isProtected.value = true;
    writeFileSync(join(t.images, "board.png"), png("new"));

    expect(() => refresh({ env: t.env, gh: t.gh })).toThrow(/protected/);
    expect(t.branchHead()).toBe(t.head);
  });

  it("GivenAPrivateRepo_WhenRefreshed_ThenImagesCommittedAndTheTableSkipped", () => {
    const t = setup();
    t.pull.base.repo.private = true;
    writeFileSync(join(t.images, "board.png"), png("new"));

    const result = refresh({ env: t.env, gh: t.gh });

    expect(result).toMatchObject({ table: "skipped", changed: [`${DIR}/board.png`] });
    expect(t.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
  });

  it("GivenTheBranchMovedAfterTheCheck_WhenRefreshed_ThenThePushIsRefusedAndNothingIsForced", () => {
    const t = setup();
    writeFileSync(join(t.images, "board.png"), png("new"));
    const gh = (args, input) => {
      const out = t.gh(args, input);
      if (args.some((a) => a.startsWith("users/"))) {
        // Someone pushes to the PR branch between the check and the push.
        const other = join(t.remote, "..", "other");
        t.run(join(t.remote, ".."), "clone", "-q", "-b", "agent/AI-1/run-1", t.remote, other);
        writeFileSync(join(other, "later.txt"), "later");
        t.run(other, "add", "-A");
        t.run(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "x");
        t.run(other, "push", "-q", "origin", "agent/AI-1/run-1");
      }
      return out;
    };

    expect(() => refresh({ env: t.env, gh })).toThrow(/push was refused/);
    expect(t.tree()).toContain("later.txt");
    expect(t.calls.some((c) => c.args.includes("PATCH"))).toBe(false);
  });

  it("GivenThePrMadeTheScreenshotsFolderASymlink_WhenRefreshed_ThenNothingIsPushed", () => {
    const t = setup({
      onMain: {},
      stored: {},
      extra: (seed) => {
        mkdirSync(join(seed, "apps/web/e2e"), { recursive: true });
        mkdirSync(join(seed, ".github/workflows"), { recursive: true });
        writeFileSync(join(seed, ".github/workflows/ci.yml"), "on: push");
        symlinkSync("../../../.github/workflows", join(seed, DIR));
      },
    });
    writeFileSync(join(t.images, "board.png"), png("new"));

    expect(() => refresh({ env: t.env, gh: t.gh })).toThrow(/not a plain folder|no .* folder/);
    expect(t.branchHead()).toBe(t.head);
  });

  it("GivenBadInputs_WhenRefreshed_ThenRefusedBeforeAnyCall", () => {
    const t = setup();
    writeFileSync(join(t.images, "board.png"), png("new"));
    const bad = (over) => () => refresh({ env: { ...t.env, ...over }, gh: t.gh });
    expect(bad({ GH_REPO: "o/r/x" })).toThrow(/GH_REPO/);
    expect(bad({ PR: "7; rm" })).toThrow(/PR must be a number/);
    expect(bad({ RENDERED_SHA: "main" })).toThrow(/RENDERED_SHA/);
    expect(bad({ SCREENSHOTS_DIR: "../x" })).toThrow(/SCREENSHOTS_DIR/);
    expect(t.calls).toEqual([]);
  });

  it("GivenAHeadThatDoesNotExist_WhenRefreshed_ThenItSaysTheFetchFailed", () => {
    const t = setup();
    writeFileSync(join(t.images, "board.png"), png("new"));
    const sha = "d".repeat(40);
    t.pull.head.sha = sha;
    expect(() => refresh({ env: { ...t.env, RENDERED_SHA: sha }, gh: t.gh })).toThrow(
      /could not fetch/,
    );
  });
});

describe("findRun", () => {
  const env = { GH_REPO: "o/r", PR: "7" };
  const runOf = (over = {}) => ({
    id: 99,
    head_sha: HEAD,
    event: "pull_request",
    status: "completed",
    conclusion: "failure",
    head_repository: { full_name: "o/r" },
    ...over,
  });
  const ghWith = ({
    pull = pullOf(),
    runs = [runOf()],
    artifacts = [{ name: "screenshot-refresh" }],
  }) => {
    const calls = [];
    const gh = (args) => {
      calls.push(args[1]);
      if (args[1].includes("/artifacts")) return { artifacts };
      if (args[1].includes("/actions/workflows/")) return { workflow_runs: runs };
      return pull;
    };
    return { gh, calls };
  };

  it("GivenAFailedScreenshotRunWithImages_ThenItsRunIdAndThePrHead", () => {
    const { gh, calls } = ghWith({});
    expect(findRun({ env, gh })).toEqual({ headSha: HEAD, runId: "99" });
    expect(calls[1]).toBe(
      `repos/o/r/actions/workflows/ui-screenshots.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=20`,
    );
    expect(calls[2]).toBe("repos/o/r/actions/runs/99/artifacts?name=screenshot-refresh");
  });

  it("GivenAPassedRunWithNoImages_ThenNoRunSoOnlyTheTable", () => {
    const { gh } = ghWith({ runs: [runOf({ conclusion: "success" })], artifacts: [] });
    expect(findRun({ env, gh })).toEqual({ headSha: HEAD, runId: null });
  });

  it("GivenAFailedRunWithNoOrExpiredImages_ThenRefused", () => {
    expect(() => findRun({ env, ...ghWith({ artifacts: [] }) })).toThrow(/without rendering/);
    const expired = [{ name: "screenshot-refresh", expired: true }];
    expect(() => findRun({ env, ...ghWith({ artifacts: expired }) })).toThrow(/without rendering/);
  });

  it("GivenNoRunOrOneStillRunning_ThenRefused", () => {
    expect(() => findRun({ env, ...ghWith({ runs: [] }) })).toThrow(/has not run/);
    const running = [runOf({ status: "in_progress", conclusion: null })];
    expect(() => findRun({ env, ...ghWith({ runs: running }) })).toThrow(/still running/);
  });

  it("GivenRunsOfAnotherHeadEventOrRepo_ThenTheyDoNotCount", () => {
    const others = [
      runOf({ head_sha: "c".repeat(40) }),
      runOf({ event: "workflow_dispatch" }),
      runOf({ head_repository: { full_name: "evil/r" } }),
    ];
    expect(() => findRun({ env, ...ghWith({ runs: others }) })).toThrow(/has not run/);
  });

  it("GivenAForkOrClosedPrOrBadInputs_ThenRefused", () => {
    const fork = pullOf({ head: { ...pullOf().head, repo: { full_name: "evil/r" } } });
    expect(() => findRun({ env, ...ghWith({ pull: fork }) })).toThrow(/fork/);
    expect(() => findRun({ env, ...ghWith({ pull: pullOf({ state: "closed" }) }) })).toThrow(
      /not open/,
    );
    expect(() => findRun({ env: { ...env, PR: "x" }, ...ghWith({}) })).toThrow(/PR must be/);
    expect(() =>
      findRun({ env: { ...env, SCREENSHOTS_WORKFLOW: "../x.yml" }, ...ghWith({}) }),
    ).toThrow(/SCREENSHOTS_WORKFLOW/);
  });
});
