import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILD_TIMEOUT_MS,
  MIN_GO,
  MODULE,
  VERSION,
  buildToolchain,
  installPlan,
  lintArgs,
  main,
  pickBase,
  toolchain,
} from "./go-lint.mjs";

describe("pickBase", () => {
  it("GivenABranchWhoseHeadMergedMainIn_WhenPicking_ThenItTakesTheForkPoint (AI-1416)", () => {
    expect(pickBase({ parents: "m branch main\n", fork: "main" })).toBe("main");
  });
  it("GivenPrMergeCommit_WhenPicked_ThenReturnsFirstParent", () => {
    expect(pickBase({ parents: "m base head\n", fork: null })).toBe("base");
  });

  it("GivenBranchOffMain_WhenPicked_ThenReturnsForkPoint", () => {
    expect(pickBase({ parents: "h p", fork: "f" })).toBe("f");
  });

  it("GivenDefaultBranchItself_WhenPicked_ThenReturnsHead", () => {
    expect(pickBase({ parents: "h p", fork: "h" })).toBe("h");
    expect(pickBase({ parents: "h", fork: null })).toBe("h");
  });

  it("GivenNoGitOutput_WhenPicked_ThenReturnsNull", () => {
    expect(pickBase({ parents: null, fork: null })).toBeNull();
  });
});

describe("toolchain", () => {
  it("GivenReleaseVersion_WhenRead_ThenReturnsToolchainName", () => {
    expect(toolchain("go1.24.1\n")).toBe("go1.24.1");
    expect(toolchain("go1.26 X:nocoverageredesign")).toBe("go1.26");
  });

  it("GivenDevBuild_WhenRead_ThenReturnsNull", () => {
    expect(toolchain("devel go1.27-abc")).toBeNull();
    expect(toolchain("")).toBeNull();
  });
});

describe("buildToolchain", () => {
  it("GivenRepoGoOlderThanTheLinterNeeds_WhenPicked_ThenReturnsMinGo", () => {
    expect(MIN_GO).toBe("go1.24.0");
    expect(buildToolchain("go1.23.4")).toBe(MIN_GO);
    expect(buildToolchain("go1.22")).toBe(MIN_GO);
  });

  it("GivenRepoGoAtOrAboveTheMinimum_WhenPicked_ThenKeepsTheRepoToolchain", () => {
    expect(buildToolchain("go1.24.0")).toBe("go1.24.0");
    expect(buildToolchain("go1.24.1")).toBe("go1.24.1");
    expect(buildToolchain("go1.26")).toBe("go1.26");
  });

  it("GivenNoToolchain_WhenPicked_ThenReturnsNull", () => {
    expect(buildToolchain(null)).toBeNull();
  });
});

describe("installPlan", () => {
  it("GivenCiRunner_WhenPlanned_ThenBuildsUnderRunnerTempWithRepoToolchain", () => {
    const plan = installPlan({
      env: { RUNNER_TEMP: "/rt", GOFLAGS: "-mod=vendor" },
      home: "/h",
      goVersion: "go1.24.1",
    });
    const dir = path.join("/rt", "golangci-lint", `${VERSION}-go1.24.1`);
    expect(plan.bin).toBe(path.join(dir, "golangci-lint"));
    expect(plan.args).toEqual(["install", `${MODULE}@${VERSION}`]);
    expect(plan.env).toMatchObject({ GOBIN: dir, GOFLAGS: "", GOTOOLCHAIN: "go1.24.1" });
  });

  it("GivenLocalMachineAndDevGo_WhenPlanned_ThenUsesUserCacheAndKeepsToolchain", () => {
    const plan = installPlan({ env: { GOTOOLCHAIN: "auto" }, home: "/h", goVersion: null });
    expect(plan.bin).toBe(
      path.join("/h", ".cache", "golangci-lint", `${VERSION}-local`, "golangci-lint"),
    );
    expect(plan.env.GOTOOLCHAIN).toBe("auto");
  });
});

describe("lintArgs", () => {
  it("GivenBase_WhenBuilt_ThenReportsOnlyNewFindingsOverTheModule", () => {
    expect(lintArgs("abc")).toEqual(["run", "--new-from-rev=abc", "./..."]);
  });
});

/** A fake `run`: answers by the longest matching command-line prefix; records every call. */
function fakeRun(answers) {
  const calls = [];
  const byLength = Object.entries(answers).sort(([a], [b]) => b.length - a.length);
  const run = (cmd, args, opts) => {
    const line = [cmd, ...args].join(" ");
    calls.push({ line, opts });
    const hit = byLength.find(([prefix]) => line.startsWith(prefix));
    return hit ? hit[1] : { status: 1, stdout: "" };
  };
  return { run, calls };
}

const ok = (stdout = "") => ({ status: 0, stdout });

const GIT = {
  "git rev-list": ok("m base head\n"),
  "git merge-base": { status: 128, stdout: "" },
};

function setup({ answers = {}, files = ["/r/go.mod"], env = { RUNNER_TEMP: "/rt" } } = {}) {
  const logs = [];
  const { run, calls } = fakeRun({ ...GIT, ...answers });
  const code = main({
    root: "/r",
    env,
    home: "/h",
    run,
    exists: (p) => files.includes(p),
    log: (m) => logs.push(m),
  });
  return { code, logs, calls };
}

describe("main", () => {
  it("GivenNoGoMod_WhenRun_ThenSkipsWithoutRunningAnything", () => {
    const { code, logs, calls } = setup({ files: [] });
    expect(code).toBe(0);
    expect(logs).toEqual(["go-lint: no go.mod; skipped"]);
    expect(calls).toEqual([]);
  });

  it("GivenGolangciLintEnv_WhenRun_ThenRunsItAgainstTheBase", () => {
    const { code, calls } = setup({
      env: { GOLANGCI_LINT: "/bin/gl" },
      answers: { "/bin/gl run": ok() },
    });
    expect(code).toBe(0);
    expect(calls.at(-1).line).toBe("/bin/gl run --new-from-rev=base ./...");
  });

  it("GivenNoBinaryYet_WhenRun_ThenInstallsThenLints", () => {
    const bin = path.join("/rt", "golangci-lint", `${VERSION}-go1.24.1`, "golangci-lint");
    const { code, calls } = setup({
      answers: {
        "go env GOVERSION": ok("go1.24.1\n"),
        "go env GOPROXY": ok("https://proxy.golang.org,direct\n"),
        "go install": ok(),
        [`${bin} run`]: { status: 1, stdout: "" },
      },
    });
    expect(calls.map((c) => c.line)).toContain(`go install ${MODULE}@${VERSION}`);
    expect(calls.at(-1).line).toBe(`${bin} run --new-from-rev=base ./...`);
    expect(code).toBe(1);
  });

  it("GivenRepoGoOlderThanTheLinterNeeds_WhenRun_ThenBuildsWithMinGo", () => {
    const bin = path.join("/rt", "golangci-lint", `${VERSION}-${MIN_GO}`, "golangci-lint");
    const { code, calls } = setup({
      answers: {
        "go env GOVERSION": ok("go1.23.4\n"),
        "go env GOPROXY": ok("https://proxy.golang.org,direct\n"),
        "go install": ok(),
        [`${bin} run`]: ok(),
      },
    });
    const install = calls.find((c) => c.line.startsWith("go install"));
    expect(install.opts.env.GOTOOLCHAIN).toBe(MIN_GO);
    expect(install.opts.timeout).toBe(BUILD_TIMEOUT_MS);
    expect(calls.at(-1).line).toBe(`${bin} run --new-from-rev=base ./...`);
    expect(code).toBe(0);
  });

  it("GivenInstallTimesOut_WhenRun_ThenFailsNamingTheCap", () => {
    const { code, logs } = setup({
      answers: {
        "go env GOVERSION": ok("go1.24.1"),
        "go env GOPROXY": ok("direct"),
        "go install": { status: null, stdout: "", error: { code: "ETIMEDOUT" } },
      },
    });
    expect(code).toBe(1);
    expect(logs[0]).toBe(`go-lint: go install ${MODULE}@${VERSION} took over 5 minutes`);
  });

  it("GivenCachedBinary_WhenRun_ThenSkipsTheInstall", () => {
    const bin = path.join("/rt", "golangci-lint", `${VERSION}-go1.24.1`, "golangci-lint");
    const { code, calls } = setup({
      files: ["/r/go.mod", bin],
      answers: { "go env GOVERSION": ok("go1.24.1"), [`${bin} run`]: ok() },
    });
    expect(code).toBe(0);
    expect(calls.some((c) => c.line.startsWith("go install"))).toBe(false);
  });

  it("GivenOfflineGo_WhenNoBinary_ThenWarnsAndPasses", () => {
    const { code, logs, calls } = setup({
      answers: { "go env GOVERSION": ok("go1.24.1"), "go env GOPROXY": ok("off\n") },
    });
    expect(code).toBe(0);
    expect(logs[0]).toMatch(/offline here \(GOPROXY=off\).*skipped here, CI's check runs it/);
    expect(calls.some((c) => c.line.startsWith("go install"))).toBe(false);
  });

  it("GivenGoReadsOnlyTheLocalModuleCache_WhenNoBinary_ThenWarnsAndPasses", () => {
    // AI-1558: the agent sandbox's setting for a project with pinned Go tools.
    const GOPROXY = "file:///tmp/go-mod/cache/download,off";
    const { code, logs, calls } = setup({
      answers: { "go env GOVERSION": ok("go1.24.1"), "go env GOPROXY": ok(`${GOPROXY}\n`) },
    });
    expect(code).toBe(0);
    expect(logs[0]).toContain(`offline here (GOPROXY=${GOPROXY})`);
    expect(calls.some((c) => c.line.startsWith("go install"))).toBe(false);
  });

  it("GivenOfflineGoMissingTheRepoToolchain_WhenRun_ThenWarnsAndPasses", () => {
    const { code, logs } = setup({ env: { GOPROXY: "off" } });
    expect(code).toBe(0);
    expect(logs[0]).toMatch(/offline here/);
  });

  it("GivenInstallFails_WhenRun_ThenFails", () => {
    const { code, logs } = setup({
      answers: { "go env GOVERSION": ok("go1.24.1"), "go env GOPROXY": ok("direct") },
    });
    expect(code).toBe(1);
    expect(logs[0]).toBe(`go-lint: go install ${MODULE}@${VERSION} failed`);
  });

  it("GivenNoGo_WhenRun_ThenFails", () => {
    const { code, logs } = setup();
    expect(code).toBe(1);
    expect(logs[0]).toMatch(/go is not installed/);
  });

  it("GivenNoGitHistory_WhenRun_ThenFails", () => {
    const { code, logs } = setup({ answers: { "git rev-list": { status: 128, stdout: "" } } });
    expect(code).toBe(1);
    expect(logs[0]).toMatch(/can't read the base commit/);
  });

  it("GivenOriginDefaultBranch_WhenRun_ThenComparesWithTheForkPoint", () => {
    const { calls } = setup({
      env: { GOLANGCI_LINT: "gl" },
      answers: { "git rev-list": ok("h p"), "git merge-base HEAD origin/HEAD": ok("f\n") },
    });
    expect(calls.at(-1).line).toBe("gl run --new-from-rev=f ./...");
  });
});

describe("the shipped preset", () => {
  const config = readFileSync(path.join(import.meta.dirname, "../template/.golangci.yml"), "utf8");

  it("GivenThePreset_WhenRead_ThenEnablesEachGateWithTheTypeScriptLimits", () => {
    expect(config).toMatch(/^version: "2"$/m);
    expect(config).toMatch(/^ {2}default: none$/m);
    for (const linter of ["depguard", "dupl", "funlen", "gocyclo", "unused"]) {
      expect(config).toMatch(new RegExp(`^ {4}- ${linter} #`, "m"));
    }
    expect(config).toMatch(/min-complexity: 15$/m);
    expect(config).toMatch(/^ {6}lines: 100$/m);
    expect(config).toMatch(/^ {2}timeout: 2m$/m);
  });
});
