#!/usr/bin/env node
// Resolves the Go modules a stopped build named (AI-1474, ADR-0737), the Go side of
// executor-packages.mjs: run from the platform checkout in the executor's `packages` job, which
// holds no credential. The names are an agent's words: they are checked here again. Go picks the
// versions from proxy.golang.org and checks every download against sum.golang.org (`downloadEnv`);
// `go get` and `go list` fetch and read source but never build or run it. The control plane checks
// the files once more before it opens the pull request (packages/domain/src/packages-go.ts).
//
// Usage: executor-go-modules.mjs names | add
//   names: env REPORT (the agent's report JSON). Prints the modules to resolve as JSON, `[]` when
//     the build didn't stop for any.
//   add: env MODULES (that JSON), WORKSPACE (the project checkout, on the default branch),
//     GOMODCACHE, OUT (the file to write: {baseSha, goModules, goFiles: [{path, content}]}),
//     ERROR_FILE.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODULE_FILES, downloadEnv, moduleDirProblem, moduleDirs } from "./executor-go.mjs";
import { MAX_PACKAGES, RELEASE_AGE_MINUTES, changedFiles, failWith } from "./executor-packages.mjs";

/** Same patterns as `packages-go.ts` in the contracts. */
const MODULE = /^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*$/;
const UNTAGGED = /^v\d+\.(0\.0-|\d+\.\d+-([^+]*\.)?0\.)\d{14}-[A-Za-z0-9]+(\+incompatible)?$/;
/** Same cap as `GO_MODULE_LIMITS.goSum`. */
const MAX_FILE = 1_000_000;
/** Versions of one module whose age is read, newest first, before giving up. */
const MAX_VERSIONS_TRIED = 20;
/** From this `go` line on, go.mod lists every module the code needs, pulled-in ones included. */
const MIN_GO = [1, 17];
const GO_TIMEOUT_MS = 240_000;

const pathIn = (dir, name) => (dir === "." ? name : `${dir}/${name}`);
const goModOf = (dir) => pathIn(dir, "go.mod");

/** The Go modules a finished build stopped for; empty for every other report. */
export function neededGoModules(reportJson) {
  let report;
  try {
    report = JSON.parse(reportJson ?? "");
  } catch {
    return [];
  }
  const needed = report?.status === "succeeded" ? report.output?.neededGoModules : null;
  const cut = (v) => String(v ?? "").slice(0, 301);
  // One past the cap, so `add` refuses a longer list with a reason.
  return (Array.isArray(needed) ? needed : [])
    .slice(0, MAX_PACKAGES + 1)
    .map((m) => ({ module: cut(m?.module), dir: cut(m?.dir) }));
}

/** The modules, checked (untrusted until now), each once per folder; throws with the reason. */
export function parseGoModules(json) {
  let list;
  try {
    list = JSON.parse(json ?? "");
  } catch {
    throw new Error("the Go modules aren't JSON");
  }
  if (!Array.isArray(list) || list.length === 0) throw new Error("no Go modules to add");
  if (list.length > MAX_PACKAGES) {
    throw new Error(`${list.length} Go modules; the cap is ${MAX_PACKAGES} per build`);
  }
  const byKey = new Map();
  for (const { module, dir } of list.map((m) => m ?? {})) {
    if (typeof module !== "string" || module.length > 200 || !MODULE.test(module)) {
      throw new Error(`"${String(module).slice(0, 80)}" isn't a public Go module path`);
    }
    // The same rule that decides whose modules a build gets downloaded, so an added one is.
    if (typeof dir !== "string" || moduleDirs([goModOf(dir)]).length === 0) {
      throw new Error(`the build didn't name a folder whose go.mod can take ${module}`);
    }
    byKey.set(`${dir} ${module}`, { module, dir });
  }
  return [...byKey.values()];
}

/** Go's own reason in its output: its last `go: ` line that isn't progress, else its last line. */
function goReason(output) {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const progress = /^go: (downloading|finding|added|upgraded|downgraded) /;
  return lines.findLast((l) => l.startsWith("go: ") && !progress.test(l)) ?? lines.at(-1) ?? "";
}

/** Runs go and returns its stdout; on failure throws `what` with Go's reason (data, capped). */
function runGo(args, { cwd, env, what }) {
  const r = spawnSync("go", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: GO_TIMEOUT_MS,
  });
  process.stdout.write(String(r.stderr ?? "").replace(/::/g, ": :"));
  if (r.status === 0) return r.stdout;
  const reason = r.error ? String(r.error) : goReason(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  throw new Error(`${what}: ${reason.replace(/^go: /, "").slice(0, 200)}`);
}

const TIME_FORMAT =
  '{{.Path}} {{.Version}} {{with .Time}}{{.UTC.Format "2006-01-02T15:04:05Z07:00"}}{{end}}';

/** What the proxy says of a module, asked from an empty folder so no go.mod can redirect it. */
function moduleFacts(env, now) {
  const cwd = mkdtempSync(join(tmpdir(), "go-modules-"));
  const list = (args, what) => runGo(["list", "-m", ...args], { cwd, env, what });
  /** The ones among `modules` (`path@version`) younger than the wait, or with no date. */
  const tooNew = (modules) =>
    list(["-f", TIME_FORMAT, ...modules], "couldn't read the age of a version")
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split(" "))
      .filter(([, , time]) => !(now - Date.parse(time) >= RELEASE_AGE_MINUTES * 60_000))
      .map(([path, version]) => `${path} ${version}`);
  /** The newest tagged version old enough: a release, or a pre-release when it has none. */
  const pick = (module) => {
    const versions = list(
      ["-versions", "-f", "{{range .Versions}}{{.}} {{end}}", module],
      `couldn't find ${module}`,
    )
      .split(/\s+/)
      .filter(Boolean);
    if (versions.length === 0) throw new Error(`${module} has no tagged version`);
    const releases = versions.filter((v) => !v.includes("-"));
    const version = (releases.length > 0 ? releases : versions)
      .slice(-MAX_VERSIONS_TRIED)
      .findLast((v) => tooNew([`${module}@${v}`]).length === 0);
    if (!version) throw new Error(`${module} has no version at least 7 days old`);
    return version;
  };
  return { tooNew, pick };
}

/** Throws unless `dir` is a real folder of the checkout with a go.mod a pull request can change. */
function checkModuleDir(workspace, dir) {
  const path = goModOf(dir);
  if (!existsSync(join(workspace, path))) {
    throw new Error(`${path} isn't on the default branch yet, so no module can be added to it`);
  }
  const problem = moduleDirProblem(workspace, dir);
  if (problem) throw new Error(`${path} can't be changed: ${problem}`);
  if (existsSync(join(workspace, dir, "vendor", "modules.txt"))) {
    throw new Error(`${dir} keeps its modules in a vendor folder, which this can't update`);
  }
}

/** Throws unless go.mod is new enough to list every module the code needs. */
function checkGoVersion(dir, version) {
  const [major = 0, minor = 0] = String(version ?? "0")
    .split(".")
    .map((n) => Number.parseInt(n, 10));
  if (major < MIN_GO[0] || (major === MIN_GO[0] && minor < MIN_GO[1])) {
    throw new Error(`${goModOf(dir)} says Go ${version ?? "nothing"}; this needs 1.17 or later`);
  }
}

/**
 * Throws unless go.mod (read by Go, `before` and `after`) gained each of `names`, kept its Go
 * version, and took only versions with a tag at least 7 days old, pulled-in ones included.
 */
function checkAdded(dir, names, { before, after }, facts) {
  const path = goModOf(dir);
  if (after.Go !== before.Go || after.Toolchain !== before.Toolchain) {
    throw new Error(`${names.join(", ")} needs Go ${after.Go} or later; ${path} says ${before.Go}`);
  }
  const was = new Map((before.Require ?? []).map((r) => [r.Path, r.Version]));
  const changed = (after.Require ?? []).filter((r) => was.get(r.Path) !== r.Version);
  const missing = names.find((name) => !changed.some((r) => r.Path === name));
  if (missing) throw new Error(`go didn't add ${missing} to ${path}`);
  const untagged = changed.find((r) => UNTAGGED.test(r.Version));
  if (untagged) {
    throw new Error(`it pulls in ${untagged.Path} at a commit with no version tag`);
  }
  const [young] = facts.tooNew(changed.map((r) => `${r.Path}@${r.Version}`));
  if (young) throw new Error(`it pulls in ${young}, which is less than 7 days old`);
}

/** Adds the modules in `workspace` and returns the changed files with the commit they sit on. */
export function add({ modulesJson, workspace, env, now = Date.now() }) {
  const named = parseGoModules(modulesJson);
  const before = new Map();
  const inDir = (dir, args, what) => runGo(args, { cwd: join(workspace, dir), env, what });
  const read = (dir) =>
    JSON.parse(inDir(dir, ["mod", "edit", "-json"], `couldn't read ${goModOf(dir)}`));
  for (const { dir } of named) {
    checkModuleDir(workspace, dir);
    before.set(dir, read(dir));
  }
  const goModules = named.filter(
    (m) => !(before.get(m.dir).Require ?? []).some((r) => r.Path === m.module),
  );
  if (goModules.length === 0) {
    const names = named.map((m) => m.module).join(", ");
    throw new Error(`the default branch already has ${names}; start the build again`);
  }
  const facts = moduleFacts(env, now);
  const dirs = [...new Set(goModules.map((m) => m.dir))].sort();
  for (const dir of dirs) {
    checkGoVersion(dir, before.get(dir).Go);
    const names = goModules.filter((m) => m.dir === dir).map((m) => m.module);
    // `/...` loads every package of the module, so whichever the build imports has what it
    // needs in go.mod and go.sum, and compiles with Go offline.
    const targets = names.flatMap((name) => {
      const version = facts.pick(name);
      process.stdout.write(`go get ${name}@${version} (${dir})\n`);
      return [`${name}@${version}`, `${name}/...@${version}`];
    });
    inDir(dir, ["get", ...targets], `go couldn't add ${names.join(", ")}`);
    checkAdded(dir, names, { before: before.get(dir), after: read(dir) }, facts);
  }
  const expected = dirs.flatMap((dir) => MODULE_FILES.map((name) => pathIn(dir, name)));
  const extra = changedFiles(workspace).filter((f) => !expected.includes(f));
  if (extra.length > 0) throw new Error(`go changed files it may not: ${extra.join(", ")}`);
  const goFiles = expected.map((path) => ({
    path,
    content: readFileSync(join(workspace, path), "utf8"),
  }));
  const big = goFiles.find((f) => f.content.length > MAX_FILE);
  if (big) throw new Error(`${big.path} is too large to send`);
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" });
  return { baseSha: baseSha.trim(), goModules, goFiles };
}

function main() {
  const [command] = process.argv.slice(2);
  const { REPORT, MODULES, WORKSPACE: root, OUT, ERROR_FILE } = process.env;
  try {
    if (command === "names") {
      process.stdout.write(JSON.stringify(neededGoModules(REPORT)));
    } else if (command === "add") {
      const env = downloadEnv(process.env);
      const result = add({ modulesJson: MODULES, workspace: root, env });
      writeFileSync(OUT, JSON.stringify(result));
      process.stdout.write(`Resolved: ${result.goFiles.map((f) => f.path).join(", ")}\n`);
    } else {
      throw new Error("usage: executor-go-modules.mjs names | add");
    }
  } catch (err) {
    failWith(err, ERROR_FILE);
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
