import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main, packageDirs, plan, workspaceGlobs } from "./eslint-split.mjs";

describe("workspaceGlobs", () => {
  it("GivenPackagesList_WhenParsed_ThenReturnsItsGlobsWithoutExclusions", () => {
    const yaml = [
      "packages:",
      "  - apps/*",
      '  - "packages/*" # libs',
      "  - '!packages/skip'",
      "onlyBuiltDependencies:",
      "  - esbuild",
    ].join("\n");
    expect(workspaceGlobs(yaml)).toEqual(["apps/*", "packages/*"]);
  });

  it("GivenNoWorkspaceFile_WhenParsed_ThenReturnsNothing", () => {
    expect(workspaceGlobs("")).toEqual([]);
  });
});

describe("packageDirs", () => {
  const dirs = { apps: ["web", "api"], packages: ["domain"] };
  const list = (d) => dirs[d] ?? [];

  it("GivenStarAndPlainGlobs_WhenExpanded_ThenReturnsSortedDirs", () => {
    expect(packageDirs(["apps/*", "packages/*/", "tools"], list)).toEqual([
      "apps/api",
      "apps/web",
      "packages/domain",
      "tools",
    ]);
  });

  it("GivenDeepGlob_WhenExpanded_ThenThrows", () => {
    expect(() => packageDirs(["packages/**"], list)).toThrow(/unsupported workspace glob/);
  });
});

describe("plan", () => {
  it("GivenNoPackages_WhenPlanned_ThenLintsTheRepoOnce", () => {
    expect(plan([], ["--fix"])).toEqual([[".", "--fix"]]);
  });

  it("GivenPackages_WhenPlanned_ThenOneRunEachThenTheRestWithThemIgnored", () => {
    expect(plan(["apps/web", "packages/domain"], ["--fix"])).toEqual([
      ["apps/web", "--no-error-on-unmatched-pattern", "--fix"],
      ["packages/domain", "--no-error-on-unmatched-pattern", "--fix"],
      [
        ".",
        "--ignore-pattern",
        "apps/web/**",
        "--ignore-pattern",
        "packages/domain/**",
        "--no-error-on-unmatched-pattern",
        "--fix",
      ],
    ]);
  });
});

describe("plan with real ESLint", () => {
  it("GivenAPackageWithNothingToLint_WhenItsRunGoes_ThenItPasses", () => {
    const root = mkdtempSync(path.join(tmpdir(), "eslint-split-empty-"));
    try {
      mkdirSync(path.join(root, "packages", "docs"), { recursive: true });
      writeFileSync(path.join(root, "packages", "docs", "README.md"), "# docs");
      writeFileSync(path.join(root, "eslint.config.js"), "export default [{}];");
      const eslint = path.resolve("node_modules/.bin/eslint");
      const [args] = plan(["packages/docs"]);
      expect(spawnSync(eslint, args, { cwd: root }).status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("main", () => {
  let root;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function repo() {
    root = mkdtempSync(path.join(tmpdir(), "eslint-split-"));
    writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    mkdirSync(path.join(root, "apps", "web"), { recursive: true });
    writeFileSync(path.join(root, "apps", "file.txt"), "not a package");
    return root;
  }

  it("GivenEveryRunPasses_WhenRun_ThenExitsZero", () => {
    const calls = [];
    const code = main(repo(), [], (cmd, args) => {
      calls.push([cmd, args[0]]);
      return { status: 0 };
    });
    expect(code).toBe(0);
    expect(calls).toEqual([
      ["eslint", "apps/web"],
      ["eslint", "."],
    ]);
  });

  it("GivenOneRunFails_WhenRun_ThenStillRunsTheRestAndFails", () => {
    const seen = [];
    const code = main(repo(), [], (_cmd, args) => {
      seen.push(args[0]);
      return { status: args[0] === "apps/web" ? 1 : 0 };
    });
    expect(seen).toEqual(["apps/web", "."]);
    expect(code).toBe(1);
  });

  it("GivenRunKilledBySignal_WhenRun_ThenFails", () => {
    expect(main(repo(), [], () => ({ status: null }))).toBe(1);
  });

  it("GivenNoWorkspaceFile_WhenRun_ThenLintsTheRepoOnce", () => {
    root = mkdtempSync(path.join(tmpdir(), "eslint-split-"));
    const seen = [];
    main(root, [], (_cmd, args) => (seen.push(args), { status: 0 }));
    expect(seen).toEqual([["."]]);
  });
});
