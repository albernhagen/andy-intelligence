import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BLOCKED_READ_TRIES,
  blockedRead,
  execute,
  failedTestFiles,
  fullPlan,
  kindOf,
  parseNameStatus,
  plan,
  planFor as planForInEnv,
  recursive,
  sandboxPlaceholder,
  sinceLastPass,
  vitestRoot,
} from "./changed-checks.mjs";
import { cleanGitEnv } from "./git-env.mjs";

/** AI-983: agent tasks on the default checks run only what their changed files need. */

const SCRIPTS = {
  lint: "node scripts/x.mjs && eslint .",
  "lint:changed": "knip && node scripts/lint-files.mjs",
  typecheck: "node scripts/gen.mjs && pnpm -r --if-present typecheck",
  test: "node scripts/gen.mjs && vitest run",
  build: "node scripts/gen.mjs && pnpm -r --if-present build",
};
const PACKAGES = [
  { dir: "packages/domain", name: "@a/domain" },
  { dir: "apps/web", name: "@a/web" },
];
const labels = (p) => ({
  lint: p.lint?.label ?? null,
  lanes: p.lanes.map((lane) => lane.map((s) => s.label)),
});
const M = (file, status = "M") => ({ status, file });

describe("changed-checks (AI-983)", () => {
  it.each([
    ["docs/a.md", "M", "doc"],
    ["packages/domain/src/a.ts", "M", "code"],
    ["packages/domain/src/a.ts", "D", "other"],
    ["scripts/a.mjs", "A", "code"],
    [".github/workflows/x.yml", "M", "other"],
    ["platform/executor/profile.json", "M", "other"],
    ["package.json", "M", "global"],
    ["apps/web/package.json", "M", "global"],
    ["pnpm-lock.yaml", "M", "global"],
    ["vitest.config.ts", "M", "global"],
    ["README.md", "M", "doc"],
  ])("GivenAFile_WhenClassified_ThenItHasItsKind %s %s", (file, status, kind) => {
    expect(kindOf(file, status)).toBe(kind);
  });

  it("GivenOneChangedPackageFile_WhenPlanned_ThenThatPackageAndItsDependentsAreChecked", () => {
    const p = plan([M("packages/domain/src/a.ts")], SCRIPTS, PACKAGES);
    expect(p.mode).toBe("selected");
    expect(labels(p)).toEqual({
      lint: "pnpm run lint:changed (1 files)",
      lanes: [
        [
          "pnpm --filter ...@a/domain run --if-present typecheck",
          "pnpm --filter ...@a/domain run --if-present build",
        ],
        ["pnpm exec vitest related --run --passWithNoTests (1 files)"],
      ],
    });
    expect(p.lanes[1][0].argv.at(-1)).toBe("./packages/domain/src/a.ts");
  });

  it("GivenOnlyDocs_WhenPlanned_ThenNoTestsTypecheckOrBuildRun", () => {
    const p = plan([M("docs/a.md"), M("packages/domain/README.md")], SCRIPTS, PACKAGES);
    expect(p.reason).toBe("docs only");
    expect(labels(p)).toEqual({ lint: "pnpm run lint:changed (2 files)", lanes: [] });
  });

  it("GivenAFileTestsReadFromDisk_WhenPlanned_ThenAllTestsRun", () => {
    const p = plan([M(".github/workflows/x.yml")], SCRIPTS, PACKAGES);
    expect(labels(p).lanes).toEqual([["pnpm run --if-present test"]]);
  });

  it("GivenADeletedFile_WhenPlanned_ThenAllTestsRunAndLintSkipsIt", () => {
    const p = plan([M("packages/domain/src/a.ts", "D"), M("docs/a.md")], SCRIPTS, PACKAGES);
    expect(p.lanes.at(-1)[0].label).toBe("pnpm run --if-present test");
    expect(p.lint.argv.slice(3)).toEqual(["./docs/a.md"]);
  });

  it.each([[null], [[M("pnpm-lock.yaml")]], [[M("tsconfig.json"), M("docs/a.md")]]])(
    "GivenNoBaseOrARootFile_WhenPlanned_ThenTheFullSuiteRuns %#",
    (changes) => {
      const p = plan(changes, SCRIPTS, PACKAGES);
      expect(p.mode).toBe("full");
      expect(labels(p)).toEqual(labels(fullPlan("")));
    },
  );

  it("GivenNoChanges_WhenPlanned_ThenTheFullSuiteRuns", () => {
    expect(plan([], SCRIPTS, PACKAGES).mode).toBe("full");
  });

  it("GivenRootScriptsThatDontRecurse_WhenPlanned_ThenTheRootsOwnScriptsRun", () => {
    const scripts = { lint: "eslint .", typecheck: "tsc -b", test: "jest", build: "tsc -b" };
    const p = plan([M("packages/domain/src/a.ts")], scripts, PACKAGES);
    expect(labels(p)).toEqual({
      lint: "pnpm run --if-present lint",
      lanes: [
        ["pnpm run --if-present typecheck", "pnpm run --if-present build"],
        ["pnpm run --if-present test"],
      ],
    });
  });

  it("GivenRecursiveTests_WhenPlanned_ThenOnlyTheTouchedPackagesTest", () => {
    const scripts = { test: "pnpm -r test" };
    const p = plan([M("apps/web/src/a.tsx")], scripts, PACKAGES);
    expect(labels(p).lanes).toEqual([["pnpm --filter ...@a/web run --if-present test"]]);
  });

  it("GivenFilesOutsideAnyPackage_WhenPlanned_ThenNoPackageTypechecks", () => {
    const p = plan([M("scripts/a.mjs")], SCRIPTS, PACKAGES);
    expect(labels(p).lanes).toEqual([
      ["pnpm exec vitest related --run --passWithNoTests (1 files)"],
    ]);
  });

  it("GivenScripts_WhenRead_ThenRecursionAndVitestAreRecognised", () => {
    expect(recursive("a && pnpm -r --if-present build")).toBe(true);
    expect(recursive("pnpm --recursive test")).toBe(true);
    expect(recursive("tsc -b")).toBe(false);
    expect(vitestRoot("node x.mjs && vitest run")).toBe(true);
    expect(vitestRoot("vitest run && node after.mjs")).toBe(false);
    expect(vitestRoot(undefined)).toBe(false);
  });

  it("GivenNameStatusOutput_WhenParsed_ThenEachFileHasItsStatus", () => {
    expect(parseNameStatus("M\0a.ts\0D\0b/c.ts\0")).toEqual([M("a.ts"), M("b/c.ts", "D")]);
  });

  it("GivenARecordedPass_WhenComparedSinceIt_ThenOnlyFilesChangedSinceRun", () => {
    const record = { base: "b1", files: { "a.ts": "h1", "b.ts": "h2", "gone.ts": "h3" } };
    const changes = [M("a.ts"), M("b.ts"), M("c.ts", "A")];
    const current = { "a.ts": "h1", "b.ts": "h9", "c.ts": "h4" };
    expect(sinceLastPass(record, "b1", changes, current)).toEqual([
      M("b.ts"),
      M("c.ts", "A"),
      M("gone.ts"),
    ]);
    expect(sinceLastPass(record, "other", changes, current)).toBeNull();
    expect(sinceLastPass(null, "b1", changes, current)).toBeNull();
  });
});

/** `planFor` runs git with process.env: give it none of the GIT_* variables a git hook exports (AI-1196). */
function planFor(root, opts) {
  const removed = Object.entries(process.env).filter(([key]) => !(key in cleanGitEnv()));
  for (const [key] of removed) delete process.env[key];
  try {
    return planForInEnv(root, opts);
  } finally {
    for (const [key, value] of removed) process.env[key] = value;
  }
}

function gitRepo() {
  const root = mkdtempSync(join(tmpdir(), "changed-checks-"));
  const sh = (...args) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: cleanGitEnv() });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  };
  sh("init", "-q", "-b", "main");
  sh("config", "user.email", "t@example.com");
  sh("config", "user.name", "t");
  writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: SCRIPTS }));
  writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
  mkdirSync(join(root, "packages/domain/src"), { recursive: true });
  writeFileSync(join(root, "packages/domain/package.json"), JSON.stringify({ name: "@a/domain" }));
  writeFileSync(join(root, "packages/domain/src/a.ts"), "export const a = 1;\n");
  sh("add", "-A");
  sh("commit", "-qm", "base");
  sh("update-ref", "refs/remotes/origin/main", "HEAD");
  return { root, sh };
}

describe("changed-checks in a checkout (AI-983)", () => {
  it("GivenAnEditAndANewFile_WhenPlanned_ThenBothAreSeenAgainstTheDefaultBranch", () => {
    const { root } = gitRepo();
    writeFileSync(join(root, "packages/domain/src/a.ts"), "export const a = 2;\n");
    writeFileSync(join(root, "packages/domain/src/b.ts"), "export const b = 1;\n");
    const { plan: p, record } = planFor(root, { since: false });
    expect(p.packages).toEqual(["@a/domain"]);
    expect(p.lanes[1][0].argv.slice(-2).sort()).toEqual([
      "./packages/domain/src/a.ts",
      "./packages/domain/src/b.ts",
    ]);
    expect(Object.keys(record.data.files).sort()).toEqual([
      "packages/domain/src/a.ts",
      "packages/domain/src/b.ts",
    ]);
  });

  it("GivenCommitsOnTheBranch_WhenPlanned_ThenTheyCountFromTheMergeBase", () => {
    const { root, sh } = gitRepo();
    sh("checkout", "-q", "-b", "pr");
    writeFileSync(join(root, "docs.md"), "x\n");
    sh("add", "-A");
    sh("commit", "-qm", "pr");
    expect(planFor(root, { since: false }).plan.reason).toBe("docs only");
  });

  it("GivenNoDefaultBranch_WhenPlanned_ThenTheFullSuiteRuns", () => {
    const { root, sh } = gitRepo();
    sh("update-ref", "-d", "refs/remotes/origin/main");
    const { plan: p, record } = planFor(root, { since: false });
    expect(p.mode).toBe("full");
    expect(record).toBeNull();
  });

  it("GivenARecordedPass_WhenRunSinceIt_ThenOnlyTheNewEditIsChecked", () => {
    const { root } = gitRepo();
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = mkdtempSync(join(tmpdir(), "changed-checks-tmp-"));
    try {
      writeFileSync(join(root, "packages/domain/src/a.ts"), "export const a = 2;\n");
      const first = planFor(root, { since: true });
      writeFileSync(first.record.file, JSON.stringify(first.record.data));
      expect(planFor(root, { since: true }).plan.mode).toBe("none");
      writeFileSync(join(root, "notes.md"), "x\n");
      const p = planFor(root, { since: true }).plan;
      expect(p.reason).toBe("since the last pass: docs only");
      expect(p.lint.argv.slice(3)).toEqual(["./notes.md"]);
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
  });

  it("GivenNoTaskTempFolder_WhenPlanned_ThenNoPassIsRecorded", () => {
    const { root } = gitRepo();
    const saved = process.env.TMPDIR;
    delete process.env.TMPDIR;
    try {
      writeFileSync(join(root, "packages/domain/src/a.ts"), "export const a = 2;\n");
      expect(planFor(root, { since: true }).record).toBeNull();
    } finally {
      if (saved !== undefined) process.env.TMPDIR = saved;
    }
  });

  it("GivenADocChange_WhenPlannedInACheckout_ThenTheTestsThatReadDocsRun", () => {
    const { root, sh } = gitRepo();
    mkdirSync(join(root, "packages/domain/test"), { recursive: true });
    writeFileSync(join(root, "packages/domain/test/docs.test.ts"), 'readFileSync("docs/a.md");\n');
    writeFileSync(join(root, "packages/domain/test/math.test.ts"), "expect(1).toBe(1);\n");
    sh("add", "-A");
    sh("commit", "-qm", "tests");
    sh("update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(root, "README.md"), "x\n");
    const p = planFor(root, { since: false }).plan;
    expect(p.lanes).toHaveLength(1);
    expect(p.lanes[0][0].argv.at(-1)).toBe("./packages/domain/test/docs.test.ts");
  });

  it("GivenTheAgentCommittedAndMovedTheBaseRef_WhenPlannedWithTheExecutorsBase_ThenTheChangeIsStillSeen", () => {
    const { root, sh } = gitRepo();
    const base = sh("rev-parse", "HEAD").trim();
    writeFileSync(join(root, "packages/domain/src/a.ts"), "export const a = 2;\n");
    sh("commit", "-qam", "hide it");
    sh("update-ref", "refs/remotes/origin/main", "HEAD");
    expect(planFor(root, { since: false }).plan.mode).toBe("full");
    expect(planFor(root, { since: false, base }).plan.packages).toEqual(["@a/domain"]);
  });

  it("GivenAFileTheIndexHidesFromDiff_WhenPlanned_ThenTheFullSuiteRuns", () => {
    const { root, sh } = gitRepo();
    writeFileSync(join(root, "packages/domain/src/a.ts"), "export const a = 2;\n");
    sh("update-index", "--skip-worktree", "packages/domain/src/a.ts");
    expect(planFor(root, { since: false }).plan.mode).toBe("full");
  });

  // AI-1355: Claude Code's sandbox binds placeholders (a /dev/null device, or an empty unreadable
  // file) at protected paths the repo lacks, such as .bash_profile. They aren't the task's change.
  // Root reads any file, so the unreadable placeholder can't be made there.
  it.skipIf(process.getuid?.() === 0)(
    "GivenSandboxPlaceholdersAtTheRoot_WhenPlanned_ThenOnlyTheRealChangeIsChecked (AI-1355)",
    () => {
      const { root } = gitRepo();
      writeFileSync(join(root, "docs.md"), "x\n");
      writeFileSync(join(root, ".bash_profile"), "");
      chmodSync(join(root, ".bash_profile"), 0o000);
      const { plan: p, record } = planFor(root, { since: false });
      expect(p.reason).toBe("docs only");
      expect(Object.keys(record.data.files)).toEqual(["docs.md"]);
    },
  );

  it("GivenAnUntrackedEntry_WhenJudged_ThenOnlyADeviceOrAnEmptyUnreadableFileIsAPlaceholder (AI-1355)", () => {
    const stat = (kind, size) => ({
      isFile: () => kind === "file",
      isSymbolicLink: () => kind === "link",
      size,
    });
    expect(sandboxPlaceholder(stat("device", 0), false)).toBe(true);
    expect(sandboxPlaceholder(stat("file", 0), false)).toBe(true);
    expect(sandboxPlaceholder(stat("file", 0), true)).toBe(false);
    expect(sandboxPlaceholder(stat("file", 5), false)).toBe(false);
    expect(sandboxPlaceholder(stat("link", 0), false)).toBe(false);
    expect(sandboxPlaceholder(null, false)).toBe(false);
  });

  it("GivenGitHookVariablesPointAtAnotherRepo_WhenPlanned_ThenThatRepoIsUntouched (AI-1196)", () => {
    const outer = mkdtempSync(join(tmpdir(), "changed-checks-outer-"));
    const run = (...args) => {
      const r = spawnSync("git", args, { cwd: outer, encoding: "utf8", env: cleanGitEnv() });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout;
    };
    run("init", "-q", "-b", "main");
    run("config", "user.email", "t@example.com");
    run("config", "user.name", "t");
    writeFileSync(join(outer, "keep.txt"), "keep\n");
    run("add", "-A");
    run("commit", "-qm", "outer");
    const before = [run("rev-parse", "HEAD"), run("ls-files", "-s")];
    const saved = { ...process.env };
    Object.assign(process.env, {
      GIT_DIR: join(outer, ".git"),
      GIT_WORK_TREE: outer,
      GIT_INDEX_FILE: join(outer, ".git", "index"),
    });
    try {
      const { root } = gitRepo();
      writeFileSync(join(root, "packages/domain/src/a.ts"), "export const a = 2;\n");
      expect(planFor(root, { since: false }).plan.packages).toEqual(["@a/domain"]);
    } finally {
      for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
    expect([run("rev-parse", "HEAD"), run("ls-files", "-s")]).toEqual(before);
  });

  it("GivenLanes_WhenExecuted_ThenEveryStepReportsAndALaneStopsAtItsFailure", async () => {
    const step = (label, code) => ({ label, argv: ["node", "-e", `process.exit(${code})`] });
    const p = {
      lint: step("lint", 0),
      lanes: [[step("typecheck", 1), step("build", 0)], [step("test", 0)]],
    };
    const results = await execute(p, process.cwd());
    expect(results.map((r) => [r.step.label, r.code]).sort()).toEqual([
      ["lint", 0],
      ["test", 0],
      ["typecheck", 1],
    ]);
  });
});

describe("blockedRead (AI-1418)", () => {
  const denied = (names) => (p) => {
    if (names.some((n) => p.endsWith(`/${n}`))) {
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    }
    if (!p.endsWith("/README.md")) throw Object.assign(new Error("absent"), { code: "ENOENT" });
  };

  it.each([
    [
      '[error] Unable to read file "CODEOWNERS":\n[error] EACCES: permission denied, open "/repo/CODEOWNERS"',
      "CODEOWNERS",
    ],
    ["open /repo/docs/adr/0124.md: permission denied", "docs/adr/0124.md"],
    ["\u001b[31mError\u001b[39m: EPERM: operation not permitted 'CODEOWNERS'.", "CODEOWNERS"],
  ])("GivenAToolNamingABlockedFile_%#_WhenRead_ThenItIsNamed", (output, path) => {
    expect(blockedRead(output, "/repo", denied(["CODEOWNERS", "0124.md"]))).toBe(path);
  });

  it("GivenOnlyReadableOrAbsentPathsOrPathsOutsideTheCheckout_WhenRead_ThenNone", () => {
    const open = denied(["secret"]);
    expect(blockedRead("README.md is fine; ../secret and /etc/secret", "/repo", open)).toBe(null);
    expect(blockedRead("expected EACCES, got permission denied", "/repo", open)).toBe(null);
  });

  it("GivenARealFailureThatOnlyMentionsABlockedFile_WhenRead_ThenNone", () => {
    const output = "FAIL owners.test.ts\nAssertionError: CODEOWNERS should list apps/web\n";
    expect(blockedRead(output, "/repo", denied(["CODEOWNERS"]))).toBe(null);
  });

  it("GivenTheDefaultOpen_WhenAFileIsReadableOrAPipe_ThenNoneAndItDoesNotWait", () => {
    const dir = mkdtempSync(join(tmpdir(), "blocked-read-"));
    writeFileSync(join(dir, "ok.txt"), "x");
    spawnSync("mkfifo", [join(dir, "pipe")]);
    const output = "EACCES: permission denied ok.txt pipe absent.txt";
    expect(blockedRead(output, dir)).toBe(null);
  });

  it("GivenMoreWordsThanTheCap_WhenRead_ThenItStopsTrying", () => {
    let tries = 0;
    const words = `EACCES ${Array.from({ length: BLOCKED_READ_TRIES + 10 }, (_, i) => `w${i}`).join(" ")}`;
    blockedRead(words, "/repo", () => {
      tries += 1;
    });
    expect(tries).toBe(BLOCKED_READ_TRIES);
  });
});

describe("failedTestFiles (AI-1529)", () => {
  it.each([
    [" FAIL  |@andy/domain| src/a.test.ts > works", ["src/a.test.ts"]],
    ["\u001b[31m❯\u001b[39m |web| ./src/b.spec.tsx (3 tests | 1 failed)", ["src/b.spec.tsx"]],
    ["packages/api test:  FAIL  src/c.test.ts > works", ["src/c.test.ts"]],
    ["--- FAIL: TestPlan\n    plan_test.go:12: got 1", ["plan_test.go"]],
    ["FAILED tests/test_api.py::test_x - OSError", ["tests/test_api.py"]],
    ["infra/main.tftest.hcl... fail", ["infra/main.tftest.hcl"]],
    [" ✓ |web| src/ok.test.ts (3 tests)\nFAIL pnpm run test\nsee src/d.test.ts", []],
  ])("GivenOutput_%j_WhenRead_ThenItsFailedFiles", (output, files) => {
    expect(failedTestFiles(output)).toEqual(files);
  });
});
