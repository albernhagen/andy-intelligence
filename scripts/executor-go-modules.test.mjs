import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crc32 } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { downloadEnv } from "./executor-go.mjs";
import { add, neededGoModules, parseGoModules } from "./executor-go-modules.mjs";
import { ROOT, WORKFLOW, stepBlock, stepScript } from "./executor-workflow-testlib.mjs";

/** AI-1474 (ADR-0737): the Go modules a stopped build named, added without running their code. */

for (const key of Object.keys(process.env)) if (key.startsWith("GIT_")) delete process.env[key];

const json = JSON.stringify;
const need = (module, dir = ".") => ({ module: `example.com/${module}`, dir });
const HOUR = 3_600_000;
const NOW = Date.parse("2026-12-31T00:00:00Z");
const OLD = "2024-01-01T00:00:00Z";
const COMMIT = "v0.0.0-20230101000000-abcdefabcdef";

function writeAll(root, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

/** A zip with its files stored as they are: what the module proxy serves. */
function zip(files) {
  const parts = [];
  const directory = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("PK\x03\x04"), common, Buffer.from(name), data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    directory.push(
      Buffer.concat([Buffer.from("PK\x01\x02\x14\x00"), common, tail, Buffer.from(name)]),
    );
    parts.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write("PK\x05\x06");
  end.writeUInt16LE(directory.length, 8);
  end.writeUInt16LE(directory.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, central, end]);
}

/** Serves one version of `example.com/<name>` from the folder `proxy`. */
function publish(proxy, name, version, { requires = [], go = "1.20", time = OLD, files } = {}) {
  const path = `example.com/${name}`;
  const dir = join(proxy, path, "@v");
  const mod = `module ${path}\n\ngo ${go}\n${requires.map((r) => `\nrequire example.com/${r}\n`).join("")}`;
  const all = { "go.mod": mod, "x.go": `package ${name}\n\nfunc F() int { return 1 }\n`, ...files };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${version}.mod`), mod);
  writeFileSync(join(dir, `${version}.info`), json({ Version: version, Time: time }));
  writeFileSync(
    join(dir, `${version}.zip`),
    zip(Object.fromEntries(Object.entries(all).map(([f, c]) => [`${path}@${version}/${f}`, c]))),
  );
  writeFileSync(join(dir, "list"), version === COMMIT ? "" : `${version}\n`, { flag: "a" });
}

const GO_MOD = "module example.com/app\n\ngo 1.21\n\nrequire example.com/dep v1.0.0\n";
const MAIN = 'package main\n\nimport "example.com/dep"\n\nfunc main() { dep.F() }\n';

describe("the Go modules a build stopped for", () => {
  const report = (output, status = "succeeded") => json({ status, output });

  it("GivenAStoppedBuild_WhenRead_ThenItsModulesAreListed", () => {
    expect(neededGoModules(report({ neededGoModules: [need("lib", "svc")] }))).toEqual([
      need("lib", "svc"),
    ]);
    const failed = report({ neededGoModules: [need("a")] }, "failed");
    for (const r of [undefined, "{", report({}), failed]) expect(neededGoModules(r)).toEqual([]);
  });

  it.each([
    ["the Go version itself", { module: "go", dir: "." }, /isn't a public Go module path/],
    ["a flag", { module: "-u", dir: "." }, /isn't a public Go module path/],
    ["a version", need("lib@v1.0.0"), /isn't a public Go module path/],
    ["a pattern", need("..."), /isn't a public Go module path/],
    ["a URL", { module: "https://example.com/x", dir: "." }, /isn't a public Go module path/],
    ["a path out", need("lib", "../x"), /didn't name a folder/],
    ["a folder no build gets modules for", need("lib", "vendor/x"), /didn't name a folder/],
  ])("GivenA module that is %s_WhenParsed_ThenItIsRefused", (_what, m, why) => {
    expect(() => parseGoModules(json([m]))).toThrow(why);
  });

  it("GivenTooManyOrRepeatedModules_WhenParsed_ThenTheCapHoldsAndRepeatsAreDropped", () => {
    expect(() => parseGoModules(json("abcdef".split("").map((n) => need(n))))).toThrow(/cap is 5/);
    expect(parseGoModules(json([need("a"), need("a"), need("a", "svc")]))).toHaveLength(2);
  });
});

// The runners have Go; a machine without it skips these.
const hasGo = spawnSync("go", ["version"]).status === 0;

describe.skipIf(!hasGo)("adding them with Go", () => {
  const proxy = mkdtempSync(join(tmpdir(), "go-proxy-"));
  /** The job's own settings, with a local proxy and no checksum database for made-up modules. */
  const env = {
    // Go builds in TMPDIR; without it, in /tmp, which the build sandbox write-denies (AI-1490).
    TMPDIR: tmpdir(),
    ...downloadEnv({ ...process.env, HOME: proxy, GOMODCACHE: join(proxy, "cache") }),
    GOPROXY: `file://${proxy}`,
    GOSUMDB: "off",
    GOFLAGS: "-mod=mod -modcacherw",
    GOCACHE: join(proxy, "build"),
  };
  const go = (cwd, args, over = {}) =>
    spawnSync("go", args, { cwd, env: { ...env, ...over }, encoding: "utf8" });

  /** A committed checkout whose root module requires `dep` v1.0.0. */
  function repo(files = {}) {
    const dir = mkdtempSync(join(tmpdir(), "go-repo-"));
    writeAll(dir, { "go.mod": GO_MOD, "main.go": MAIN, ...files });
    expect(go(dir, ["mod", "download", "all"]).status).toBe(0);
    const git = (...a) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@e", ...a], {
        cwd: dir,
        encoding: "utf8",
      });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "x");
    return { dir, head: git("rev-parse", "HEAD").trim() };
  }
  const run = (dir, ...modules) =>
    add({ modulesJson: json(modules), workspace: dir, env, now: NOW });

  beforeAll(() => {
    publish(proxy, "dep", "v1.0.0");
    publish(proxy, "dep", "v1.1.0");
    publish(proxy, "other", "v0.2.0");
    const lib = {
      requires: ["dep v1.1.0", "other v0.2.0"],
      files: {
        "sub/s.go":
          'package sub\n\nimport (\n\t"example.com/dep"\n\t"example.com/other"\n)\n\nfunc S() int { return dep.F() + other.F() }\n',
      },
    };
    publish(proxy, "lib", "v1.2.0", lib);
    publish(proxy, "lib", "v1.3.0-rc.1", lib);
    publish(proxy, "lib", "v1.4.0", { ...lib, time: new Date(NOW - 167 * HOUR).toISOString() });
    publish(proxy, "young", "v1.0.0", { time: new Date(NOW - HOUR).toISOString() });
    publish(proxy, "commit", COMMIT);
    const uses = (name) => ({ "y.go": `package x\n\nimport _ "example.com/${name}"\n` });
    publish(proxy, "pullsyoung", "v1.0.0", {
      requires: ["young v1.0.0"],
      files: { "x.go": "package x\n", ...uses("young") },
    });
    publish(proxy, "pullscommit", "v1.0.0", {
      requires: [`commit ${COMMIT}`],
      files: { "x.go": "package x\n", ...uses("commit") },
    });
    publish(proxy, "newer", "v1.0.0", { go: "1.22" });
    publish(proxy, "future", "v1.0.0", { go: "1.999" });
  });

  it("GivenAModule_WhenAdded_ThenItsNewestOldEnoughReleaseGoesInWithWhatItNeeds", () => {
    const { dir, head } = repo();
    const r = run(dir, need("lib"));
    expect(r.baseSha).toBe(head);
    expect(r.goModules).toEqual([need("lib")]);
    expect(r.goFiles.map((f) => f.path)).toEqual(["go.mod", "go.sum"]);
    const [mod, sum] = r.goFiles.map((f) => f.content);
    // v1.4.0 is an hour short of 7 days old; the pre-release is no release.
    expect(mod).toContain("example.com/lib v1.2.0");
    expect(mod).toContain("example.com/other v0.2.0");
    expect(mod).toContain("example.com/dep v1.1.0");
    expect(mod).toContain("\ngo 1.21\n");
    expect(sum).toMatch(/^example\.com\/lib v1\.2\.0 h1:/m);
  });

  it("GivenThePrMerged_WhenABuildImportsAnyPackageOfTheModule_ThenItCompilesWithGoOffline", () => {
    const { dir } = repo();
    const { goFiles } = run(dir, need("lib"));
    writeAll(dir, Object.fromEntries(goFiles.map((f) => [f.path, f.content])));
    // As the executor does before the agent, into a cache of its own.
    const cache = { GOMODCACHE: join(proxy, "cache-next-build") };
    expect(go(dir, ["mod", "download", "all"], cache).status).toBe(0);
    writeAll(dir, {
      "use/u.go": 'package use\n\nimport "example.com/lib/sub"\n\nvar X = sub.S()\n',
    });
    // As the sandbox has it: no proxy, and the checksum database it can't reach.
    const offline = { ...cache, GOPROXY: "off", GOSUMDB: "sum.golang.org" };
    const built = go(dir, ["build", "./..."], offline);
    expect(built.status, built.stderr).toBe(0);
  });

  it("GivenAModuleInAFolderWithoutGoSum_WhenAdded_ThenOnlyThatFoldersFilesAreSent", () => {
    const { dir } = repo({ "svc/go.mod": "module example.com/svc\n\ngo 1.21\n" });
    const r = run(dir, need("other", "svc"));
    expect(r.goFiles.map((f) => f.path)).toEqual(["svc/go.mod", "svc/go.sum"]);
    expect(readFileSync(join(dir, "go.mod"), "utf8")).toBe(GO_MOD);
  });

  it.each([
    ["an unknown module", need("nope"), /couldn't find example\.com\/nope/],
    ["only versions that are too new", need("young"), /no version at least 7 days old/],
    ["no tagged version", need("commit"), /has no tagged version/],
    ["a newer Go than go.mod's", need("newer"), /needs Go 1\.22 or later; go\.mod says 1\.21/],
    ["a newer Go than the build's", need("future"), /requires go >= 1\.999/],
    ["a pulled-in version that is too new", need("pullsyoung"), /young v1\.0\.0, which is less/],
    ["a pulled-in commit", need("pullscommit"), /example\.com\/commit at a commit with no version/],
    ["a folder not on main", need("lib", "new"), /new\/go\.mod isn't on the default branch/],
    ["a module it has", need("dep"), /already has example\.com\/dep/],
  ])("GivenA module with %s_WhenAdded_ThenTheReasonIsGiven", (_what, m, why) => {
    expect(() => run(repo().dir, m)).toThrow(why);
  });

  it("GivenAFolderItCantChangeSafely_WhenAdded_ThenItIsRefused", () => {
    const vendored = repo({ "vendor/modules.txt": "" });
    expect(() => run(vendored.dir, need("lib"))).toThrow(/vendor folder/);
    const old = repo({ "svc/go.mod": "module example.com/svc\n\ngo 1.16\n" });
    expect(() => run(old.dir, need("lib", "svc"))).toThrow(/says Go 1\.16; this needs 1\.17/);
    const linked = repo();
    symlinkSync(repo().dir, join(linked.dir, "svc"));
    expect(() => run(linked.dir, need("lib", "svc"))).toThrow(/a symlinked directory/);
  });
});

describe("the executor workflow with Go modules", () => {
  const job = WORKFLOW.slice(
    WORKFLOW.indexOf("\n  packages:\n"),
    WORKFLOW.indexOf("\n  publish:\n"),
  );

  /** Runs a step with the platform's scripts at $RUNNER_TEMP/platform, or `fakes` in their place. */
  function step(name, env, fakes) {
    const dir = mkdtempSync(join(tmpdir(), "go-step-"));
    const out = join(dir, "out");
    writeFileSync(out, "");
    if (fakes) writeAll(dir, fakes);
    else {
      mkdirSync(join(dir, "platform"));
      symlinkSync(join(ROOT, "scripts"), join(dir, "platform/scripts"));
    }
    const runner = { RUNNER_TEMP: join(dir, fakes ? "temp" : "."), GITHUB_OUTPUT: out };
    const r = spawnSync("bash", ["-eo", "pipefail", "-c", stepScript(name)], {
      cwd: dir,
      env: { ...process.env, ...runner, ...env },
      encoding: "utf8",
    });
    return { ...r, out: readFileSync(out, "utf8") };
  }

  it("GivenABuildThatNamesBoth_WhenRead_ThenTheNpmPackagesGoFirst", () => {
    const read = (output) => {
      const REPORT = json({ status: "succeeded", output });
      return step("Read the packages the build needs", { REPORT }).out;
    };
    const neededModules = { neededGoModules: [need("lib")] };
    expect(read(neededModules)).toBe(`packages=[]\ngo_modules=${json([need("lib")])}\n`);
    const plan = { packages: [{ name: "zod", kind: "dev", workspace: "." }] };
    expect(read({ ...neededModules, neededPackages: ["zod"], plan })).toMatch(
      /^packages=\[\{"name":"zod".*\ngo_modules=\[\]\n$/,
    );
  });

  it("GivenOnlyGoModules_WhenTheJobRuns_ThenTheGoScriptAddsThem", () => {
    const scripts = ".executor-platform/scripts";
    const fakes = {
      "temp/x": "",
      [`${scripts}/executor-packages.mjs`]: 'console.log("npm")',
      [`${scripts}/executor-go-modules.mjs`]: 'console.log("go")',
    };
    const added = (env) => step("Add the packages", env, fakes).stdout.trim();
    expect(added({ PACKAGES: "[]", MODULES: json([need("lib")]) })).toBe("go");
    expect(added({ PACKAGES: '[{"name":"zod"}]', MODULES: "[]" })).toBe("npm");
  });

  it("GivenTheJob_WhenRead_ThenItRunsForGoModulesWithoutACredentialOrABuild", () => {
    expect(job).toContain("needs.agent.outputs.go_modules != '[]'");
    expect(job).not.toMatch(/secrets\.|id-token|environment:|contents: write|github\.token/);
    expect(job).not.toMatch(/go (build|run|test|generate|install|vet)\b/);
    expect(stepBlock("Set up Go (packages)").join("\n")).toContain("go-version: stable");
    // The build that stopped publishes nothing.
    expect(WORKFLOW).toContain(
      "(needs.agent.outputs.go_modules == '' || needs.agent.outputs.go_modules == '[]')) ||",
    );
  });
});
