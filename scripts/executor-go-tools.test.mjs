import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { dirsCommand, downloadCommand, downloadEnv } from "./executor-go.mjs";
import { COMMIT, publish, writeAll } from "./executor-go-testlib.mjs";
import { MAX_TOOLS, downloadTools, goTools } from "./executor-go-tools.mjs";
import { ROOT, stepBlock } from "./executor-workflow-testlib.mjs";
import { cleanGitEnv } from "./git-env.mjs";

/** AI-1558 (ADR-0788): the Go tools a project's checks run with `go run <package>@<version>`. */

const STATICCHECK = "honnef.co/go/tools/cmd/staticcheck";
const tools = (...makefiles) => goTools({ checks: [], makefiles });

describe("finding the tools", () => {
  it("GivenACheckThatRunsAPinnedTool_WhenRead_ThenTheToolIsListed", () => {
    const checks = [
      "go vet ./...",
      `go run ${STATICCHECK}@v0.6.1 ./...`,
      "go run -mod=mod github.com/BurntSushi/toml/cmd/tomlv@v1.4.0 a.toml",
    ];
    expect(goTools({ checks, makefiles: [] })).toEqual([
      `${STATICCHECK}@v0.6.1`,
      "github.com/BurntSushi/toml/cmd/tomlv@v1.4.0",
    ]);
  });

  it("GivenAMakefileLikeMedis_WhenRead_ThenItsVariablesAreFilledIn", () => {
    const makefile = `GO ?= go
STATICCHECK_VERSION := v0.6.1 # keep in step with CI
STATICCHECK = $(GO) run ${STATICCHECK}@$(STATICCHECK_VERSION)

.PHONY: staticcheck
staticcheck:
\t@cd apps/api && $(STATICCHECK) ./...
vuln:
\t\${GO} run \\
\t\tgolang.org/x/vuln/cmd/govulncheck@v1.1.4 ./...
`;
    expect(tools(makefile)).toEqual([
      `${STATICCHECK}@v0.6.1`,
      "golang.org/x/vuln/cmd/govulncheck@v1.1.4",
    ]);
  });

  it("GivenAVersionInAnIncludedFile_WhenRead_ThenEachFilesOwnValueWins", () => {
    const run = `x:\n\tgo run ${STATICCHECK}@$(V) ./...\n`;
    expect(tools(run, "V := v0.5.1\n", `V = v0.6.1\n${run}`)).toEqual([
      `${STATICCHECK}@v0.5.1`,
      `${STATICCHECK}@v0.6.1`,
    ]);
  });

  it("GivenAReleaseTag_WhenRead_ThenItCountsAsAnExactVersion", () => {
    expect(tools(`x:\n\tgo run "${STATICCHECK}@2025.1.1" ./...\n`)).toEqual([
      `${STATICCHECK}@2025.1.1`,
    ]);
  });

  it.each([
    ["no version", `go run ${STATICCHECK}`],
    ["the newest version", `go run ${STATICCHECK}@latest`],
    ["a branch", `go run ${STATICCHECK}@master`],
    ["part of a version", `go run ${STATICCHECK}@v0.6`],
    ["a version no variable gives", `go run ${STATICCHECK}@$(NOPE)`],
    ["the project's own code", "go run ./cmd/app@v1.0.0"],
    ["a path out", "go run example.com/../x@v1.0.0"],
    ["a flag for a package", "go run -exec=sh@v1.0.0"],
    ["another command", `cargo run ${STATICCHECK}@v0.6.1`],
    ["a comment", `# go run ${STATICCHECK}@v0.6.1`],
  ])("GivenA line with %s_WhenRead_ThenNothingIsListed", (_what, line) => {
    expect(tools(`${line}\n`)).toEqual([]);
  });

  it("GivenManyOrRepeatedTools_WhenRead_ThenRepeatsAreDroppedAndTheCapHolds", () => {
    const line = (n) => `go run example.com/t${n}@v1.0.0\n`;
    expect(tools(line(1) + line(1))).toEqual(["example.com/t1@v1.0.0"]);
    expect(tools(Array.from({ length: 30 }, (_, n) => line(n)).join(""))).toHaveLength(MAX_TOOLS);
  });

  it("GivenVariablesThatGrowWithoutEnd_WhenRead_ThenItStillEnds", () => {
    const bomb = `A = ${"$(B)".repeat(100)}\nB = ${"$(A)".repeat(100)}\nx:\n\t${"$(A)".repeat(900)}\n`;
    expect(tools(bomb.repeat(5))).toEqual([]);
  });
});

// The runners have Go; a machine without it skips these.
const hasGo = spawnSync("go", ["version"]).status === 0;

describe.skipIf(!hasGo)("downloading them with Go", () => {
  const dir = mkdtempSync(join(tmpdir(), "go-tools-"));
  const proxy = join(dir, "proxy");
  /** The step's own settings, with a local proxy and no checksum database for made-up modules. */
  const settings = (cache) => ({
    TMPDIR: tmpdir(),
    ...downloadEnv({ ...process.env, HOME: dir, GOMODCACHE: cache }),
    GOPROXY: `file://${proxy}`,
    GOSUMDB: "off",
    GOFLAGS: "-mod=mod -modcacherw",
  });
  /** The agent's Go settings, as the workflow writes them when the project has tools. */
  const agentEnv = (cache) => {
    const block = stepBlock("Claude Code").join("\n");
    const value = (name) =>
      new RegExp(`^ +${name}: .*outputs\\.tools != '\\[\\]' && '([^']+)'`, "m").exec(block)[1];
    return {
      PATH: process.env.PATH,
      HOME: dir,
      TMPDIR: tmpdir(),
      GOPROXY: value("GOPROXY").replace("/tmp/go-mod", cache),
      GOSUMDB: value("GOSUMDB"),
      GOMODCACHE: cache,
      GOFLAGS: "-mod=mod",
      GOCACHE: join(dir, "build"),
      GOPATH: join(dir, "go"),
      GOTOOLCHAIN: "local",
      GOENV: "off",
      GOTELEMETRY: "off",
    };
  };
  const project = join(dir, "project");

  beforeAll(() => {
    publish(proxy, "dep", "v1.0.0");
    const main =
      'package main\n\nimport (\n\t"fmt"\n\n\t"example.com/dep"\n)\n\nfunc main() { fmt.Println("linted", dep.F()) }\n';
    for (const v of ["v1.2.3", "v1.3.0", COMMIT]) {
      publish(proxy, "tool", v, {
        requires: ["dep v1.0.0"],
        files: { "cmd/lint/main.go": main },
      });
    }
    // A release tag that isn't a Go version, as staticcheck's 2025.1.1: the proxy says which it is.
    writeFileSync(
      join(proxy, "example.com/tool/@v/2025.1.1.info"),
      JSON.stringify({ Version: "v1.2.3", Time: "2024-01-01T00:00:00Z" }),
    );
    // The project's own go.mod asks for a module nobody downloaded; the tool must not care.
    writeAll(project, { "go.mod": "module example.com/app\n\nrequire example.com/gone v1.0.0\n" });
  });

  it.each(["v1.2.3", "2025.1.1", COMMIT])(
    "GivenATool at %s_WhenDownloaded_ThenTheSandboxRunsItWithNoNetworkFromAReadOnlyCache",
    (version) => {
      const cache = join(dir, `cache-${version}`);
      const tool = `example.com/tool/cmd/lint@${version}`;
      const logs = [];
      downloadTools({
        tools: [tool],
        env: settings(cache),
        until: Date.now() + 60_000,
        log: (l) => logs.push(l),
      });
      expect(logs).toEqual([`go install -n ${tool} (downloads only)`]);
      const env = agentEnv(cache);
      execFileSync("chmod", ["-R", "a-w", cache]);
      const run = spawnSync("go", ["run", tool], { cwd: project, env, encoding: "utf8" });
      execFileSync("chmod", ["-R", "u+w", cache]);
      expect(run.stdout, run.stderr).toBe("linted 1\n");
      // Nothing was built or installed outside the sandbox.
      expect(spawnSync("ls", [join(dir, "go/bin")]).status).not.toBe(0);
    },
  );

  const quietly = (tools, env) =>
    downloadTools({ tools, env, until: Date.now() + 60_000, log: () => {} });

  it("GivenAToolsDependency_WhenProjectCodeImportsIt_ThenNoGoCommandAddsItToGoMod", () => {
    const cache = join(dir, "cache-own");
    const app = join(dir, "app");
    const goMod = "module example.com/app\n\ngo 1.21\n";
    const main = 'package main\n\nimport "example.com/dep"\n\nfunc main() { dep.F() }\n';
    writeAll(app, { "go.mod": goMod, "main.go": main });
    const tool = "example.com/tool/cmd/lint@v1.2.3";
    quietly([tool], settings(cache));
    const go = (...args) =>
      spawnSync("go", args, { cwd: app, env: agentEnv(cache), encoding: "utf8" });
    for (const args of [
      ["build", "./..."],
      ["mod", "tidy"],
      ["get", "example.com/dep"],
      ["get", "example.com/dep@v1.0.0"],
    ]) {
      const run = go(...args);
      expect(run.status, `go ${args.join(" ")}`).not.toBe(0);
      expect(run.stderr).toContain("module lookup disabled");
    }
    expect(readFileSync(join(app, "go.mod"), "utf8")).toBe(goMod);
    expect(go("run", tool).stdout).toBe("linted 1\n");
  });

  it("GivenAModuleTheProjectHas_WhenAToolNeedsItToo_ThenItsRecordStays", () => {
    const cache = join(dir, "cache-shared");
    const env = settings(cache);
    const app = join(dir, "app-shared");
    const goMod = "module example.com/app\n\ngo 1.21\n\nrequire example.com/dep v1.0.0\n";
    writeAll(app, { "go.mod": goMod });
    execFileSync("go", ["mod", "download", "all"], { cwd: app, env });
    quietly(["example.com/tool/cmd/lint@v1.2.3"], env);
    readFileSync(join(cache, "cache/download/example.com/dep/@v/v1.0.0.info"));
  });

  it("GivenAToolThatCantBeFetched_WhenDownloaded_ThenItWarnsOnOneLineAndTheNextIsFetched", () => {
    const cache = join(dir, "cache-warn");
    const logs = [];
    downloadTools({
      tools: ["example.com/nope@v1.0.0", "example.com/tool/cmd/lint@v1.3.0"],
      env: settings(cache),
      until: Date.now() + 60_000,
      log: (l) => logs.push(l),
    });
    const warnings = logs.filter((l) => l.startsWith("::warning"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("Couldn't download example.com/nope@v1.0.0");
    expect(warnings[0]).not.toContain("\n");
    readFileSync(join(cache, "cache/download/example.com/tool/@v/v1.3.0.zip"));
  });

  it("GivenNoTimeLeft_WhenDownloaded_ThenTheToolIsSkippedWithAWarning", () => {
    const logs = [];
    downloadTools({
      tools: ["example.com/tool/cmd/lint@v1.3.0"],
      env: settings(join(dir, "cache-late")),
      until: Date.now() - 1,
      log: (l) => logs.push(l),
    });
    expect(logs).toEqual([expect.stringMatching(/^::warning .*out of time/)]);
  });
});

describe("the executor's find step", () => {
  /** Runs `executor-go.mjs dirs` on a repo with `files`; returns its outputs. */
  function find(files, checks = []) {
    const root = mkdtempSync(join(tmpdir(), "go-find-"));
    writeAll(root, files);
    const env = cleanGitEnv();
    const git = (...a) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...a], { cwd: root, env });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "x");
    const out = join(mkdtempSync(join(tmpdir(), "go-find-out-")), "out");
    dirsCommand({
      ...env,
      GIT_DIR: join(root, ".git"),
      GITHUB_OUTPUT: out,
      CHECKS: JSON.stringify(checks),
    });
    return Object.fromEntries(
      readFileSync(out, "utf8")
        .trim()
        .split("\n")
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    );
  }
  const makefile = `staticcheck:\n\tgo run ${STATICCHECK}@v0.6.1 ./...\n`;
  const found = JSON.stringify([`${STATICCHECK}@v0.6.1`]);

  it("GivenAMakefileTarget_WhenFound_ThenTheToolIsListedWithTheModules", () => {
    expect(
      find({ "go.mod": "module m\n", Makefile: "all:\n", "svc/Makefile": makefile }, ["make all"]),
    ).toEqual({ found: "true", dirs: '["."]', tools: found });
  });

  it("GivenNoGoMod_WhenACheckRunsATool_ThenGoIsStillSetUp", () => {
    expect(find({ "a.txt": "" }, [`go run ${STATICCHECK}@v0.6.1 ./...`])).toEqual({
      found: "true",
      dirs: "[]",
      tools: found,
    });
  });

  it("GivenNoGo_WhenFound_ThenNothingIsSetUp", () => {
    expect(find({ "vendor/x/Makefile": makefile }, ["pnpm run lint"])).toEqual({
      found: "false",
      dirs: "[]",
      tools: "[]",
    });
  });

  it("GivenAGoLintFromBeforeThis_WhenFound_ThenTheToolsWaitForTheBaselineUpdate", () => {
    // It skips golangci-lint only at GOPROXY=off; with the tools' setting, its lint would fail.
    const files = { Makefile: makefile, "go.mod": "module m\n" };
    const old = 'if (env.GOPROXY === "off") skip();\n';
    const current = readFileSync(join(ROOT, "scripts/go-lint.mjs"), "utf8");
    expect(find({ ...files, "scripts/go-lint.mjs": old }).tools).toBe("[]");
    expect(find({ ...files, "scripts/go-lint.mjs": current }).tools).toBe(found);
  });
});

describe("the executor's download step", () => {
  const run = (env) => () => downloadCommand({ PATH: process.env.PATH, ...env });

  it("GivenNothingToDownload_WhenRun_ThenTheToolProxyIsEmpty", () => {
    const cache = mkdtempSync(join(tmpdir(), "go-none-"));
    run({ DIRS: "[]", TOOLS: "[]", GOMODCACHE: cache })();
    expect(readdirSync(join(cache, "tool-proxy"))).toEqual([]);
  });

  it.each([
    ["a folder outside the checkout", { DIRS: '[".."]' }, /list of module directories/],
    ["a tool at no exact version", { TOOLS: '["example.com/x@latest"]' }, /list of tools/],
  ])("GivenAList_With_%s_WhenRun_ThenItIsRefused", (_what, env, why) => {
    expect(run(env)).toThrow(why);
  });
});

describe("the workflow's Go settings", () => {
  it("GivenTheAgentAndTheCheckRun_WhenCompared_ThenTheirGoSettingsAreTheSame", () => {
    const go = (name) => stepBlock(name).filter((l) => /^ +GO[A-Z]+:/.test(l));
    expect(go("Claude Code")).toHaveLength(9);
    expect(go("Run the checks (sync)")).toEqual(go("Claude Code"));
  });
});
