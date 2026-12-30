#!/usr/bin/env node
// Executor packages (AI-1437, ADR-0707; safety rules from ADR-0156): adds the npm packages a build
// stopped for, outside the sandbox. claude-executor.yml's `deps` job runs `resolve` from the
// platform's own checkout, with no model credential, App token or OIDC token; the agent job runs
// `apply` before the agent and `check` after it. The package list is untrusted agent output:
// checked again here, and only ever an argument to pnpm, never through a shell.
//
// Usage: executor-deps.mjs resolve | apply | check
//   resolve: env PACKAGES (JSON), WORKSPACE (the project checkout), OUT (a new folder for the
//     result), GITHUB_OUTPUT. Writes OUT/manifest.json ({ baseSha, files }) and OUT/files/<path>;
//     outputs `base_sha`, or `error` with the reason (exit 1).
//   apply: env PACKAGES, WORKSPACE, GIT_DIR (the pre-agent .git copy), DEPS (the downloaded OUT).
//   check: env WORKSPACE, DEPS. Prints the applied files that no longer match, one per line.
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { pnpmOffenders } from "./lockfile-sources.mjs";

/** Copies of packages/contracts/src/entities/packages.ts; a test holds the rules equal. */
export const MAX_PACKAGES = 5;
const NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PLACE = /^(\.|[A-Za-z0-9_@][A-Za-z0-9._@-]*(\/[A-Za-z0-9_@][A-Za-z0-9._@-]*)*)$/;
const SCRIPT_NAME = /^[a-z][a-z0-9:_-]{0,49}$/;
const LIFECYCLE_SCRIPT =
  /^((pre|post)?(install|uninstall|prepare|publish|pack|version)|(pre|post)(test|start|stop|restart)|prepublish|dependencies)$/;
const COMMAND = /^[A-Za-z0-9][A-Za-z0-9 ._/:=@+,-]*$/;

/** What pnpm may write for a new package: no `workspace:`, `catalog:`, alias, link or URL. */
const VERSION = /^[~^]?\d+\.\d+\.\d+[0-9A-Za-z.+-]*$/;

/** Only versions at least 7 days old, the cooldown Dependabot uses (minutes). */
export const COOLDOWN_MINUTES = 10_080;
/** pnpm ignores the cooldown before this version. */
const MIN_PNPM = [10, 16];
/** One pnpm call, its own retries included; the job stops at 10 minutes. */
const PNPM_TIMEOUT_MS = 180_000;
const LOCKFILE = "pnpm-lock.yaml";
/** Characters of the reason that reach the ticket. */
const REASON_MAX = 700;

/** A refusal or failure, in words for the ticket. */
export class PackagesError extends Error {}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function scriptProblem(name, script) {
  if (script === null || script === undefined) return null;
  if (!isObject(script)) return `${name}: its script isn't a name and a command`;
  if (!matches(script.name, SCRIPT_NAME, 50) || LIFECYCLE_SCRIPT.test(script.name))
    return `${name}: its script name isn't allowed`;
  if (!matches(script.command, COMMAND, 200)) return `${name}: its script isn't one plain command`;
  return null;
}

const matches = (v, pattern, max) => typeof v === "string" && v.length <= max && pattern.test(v);

/** What is wrong with one package of the list, or null. */
function packageProblem(p) {
  if (!matches(p?.name, NAME, 214))
    return `"${String(p?.name ?? "").slice(0, 80)}" isn't a plain npm registry name`;
  if (p.kind !== "runtime" && p.kind !== "dev")
    return `${p.name}: neither a runtime nor a dev dependency`;
  if (!matches(p.workspace, PLACE, 300) || p.workspace.split("/").includes(".."))
    return `${p.name}: its workspace isn't a folder in the repo`;
  return scriptProblem(p.name, p.script);
}

/** The checked package list; throws `PackagesError` naming what is wrong. */
export function parsePackages(text) {
  let list;
  try {
    list = JSON.parse(text ?? "");
  } catch {
    list = null;
  }
  if (!Array.isArray(list) || list.length === 0) throw new PackagesError("no package list");
  if (list.length > MAX_PACKAGES)
    throw new PackagesError(`${list.length} packages; the cap is ${MAX_PACKAGES} per ticket`);
  for (const p of list) {
    const problem = packageProblem(p);
    if (problem) throw new PackagesError(problem);
  }
  if (new Set(list.map((p) => p.name)).size !== list.length)
    throw new PackagesError("a package is listed twice");
  return list;
}

const manifestOf = (p) => (p.workspace === "." ? "package.json" : `${p.workspace}/package.json`);

/** The only files a package list may change. */
export const expectedFiles = (packages) => [...new Set([...packages.map(manifestOf), LOCKFILE])];

/** Whether `rel` is a regular file under `root` reached through no symlink. */
function isPlainFile(root, rel) {
  try {
    const base = realpathSync(root);
    const abs = join(base, rel);
    return (
      realpathSync(dirname(abs)) === resolvePath(base, dirname(rel)) && lstatSync(abs).isFile()
    );
  } catch {
    return false;
  }
}

/** git with no hooks, fsmonitor or user config: it runs no project code. */
function git(cwd, args) {
  const safe = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  return execFileSync("git", [...safe, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    stdio: ["ignore", "pipe", "ignore"],
  }).trimEnd();
}

/** pnpm with nothing of the job's environment but where to find programs and its own folders. */
function runPnpm(cwd, args) {
  const names = ["PATH", "HOME", "PNPM_HOME", "TMPDIR"];
  const env = Object.fromEntries(names.map((k) => [k, process.env[k]]).filter(([, v]) => v));
  const r = spawnSync("pnpm", args, {
    cwd,
    encoding: "utf8",
    env: { ...env, CI: "true" },
    timeout: PNPM_TIMEOUT_MS,
  });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}\n${r.error ?? ""}` };
}

/** pnpm's own error line, else the end of its output (stack lines left out), on one line. */
export function pnpmReason(out) {
  const lines = out
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !/^at .+:\d+\)?$/.test(l));
  const at = lines.findIndex((l) => /\bERR_[A-Z_]+|^\w*Error: /.test(l));
  return (at >= 0 ? lines.slice(at, at + 3) : lines.slice(-3)).join(" ").slice(0, 500);
}

const readManifest = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Refuses a project whose pnpm or settings would let a version skip the cooldown. */
function checkProject(root, places, pnpm) {
  if (!isPlainFile(root, LOCKFILE) || !isPlainFile(root, "package.json"))
    throw new PackagesError(
      "the repo has no pnpm lockfile at its root; only pnpm repos get packages",
    );
  const version = pnpm(root, ["--version"]).out.trim();
  const [major, minor] = version.split(".").map(Number);
  if (!(major > MIN_PNPM[0] || (major === MIN_PNPM[0] && minor >= MIN_PNPM[1])))
    throw new PackagesError(
      `the repo's pnpm is ${version.slice(0, 40)}; ${MIN_PNPM.join(".")} or newer is needed for the 7-day wait on new versions`,
    );
  const settings = places.map((p) => (p === "." ? ".npmrc" : `${p}/.npmrc`));
  for (const file of new Set(["pnpm-workspace.yaml", ".npmrc", ...settings, "package.json"])) {
    if (!isPlainFile(root, file)) continue;
    const text = readFileSync(join(root, file), "utf8");
    if (/minimum-?release-?age-?exclude/i.test(text))
      throw new PackagesError(`${file} exempts packages from the 7-day wait on new versions`);
    // pnpm leaves another registry's address out of the lockfile, so it is refused here.
    const host = file === "package.json" ? null : otherHost(text);
    if (host) throw new PackagesError(`${file} names ${host}, a source outside the npm registry`);
  }
}

/** The first host but npm's that a settings file names outside comments; null when none. */
function otherHost(text) {
  for (const line of text.split("\n").filter((l) => !/^\s*[#;]/.test(l))) {
    for (const [, host] of line.matchAll(/\/\/([A-Za-z0-9.-]+)/g))
      if (host.toLowerCase() !== "registry.npmjs.org") return host.slice(0, 100);
  }
  return null;
}

/** Adds the packages' scripts to one manifest, keeping its indent; an equal one is left alone. */
function addScripts(path, packages) {
  const text = readFileSync(path, "utf8");
  const manifest = JSON.parse(text);
  const scripts = { ...manifest.scripts };
  let changed = false;
  for (const { script } of packages) {
    if (!script || scripts[script.name] === script.command) continue;
    const { name, command } = script;
    if (Object.hasOwn(scripts, name))
      throw new PackagesError(`the script "${name}" already exists and runs something else`);
    // pnpm runs pre<name> and post<name> around <name>, so neither side may already be there.
    const around = [`pre${name}`, `post${name}`, name.replace(/^(pre|post)/, "")];
    const hit = around.find((n) => n !== name && Object.hasOwn(scripts, n));
    if (hit) throw new PackagesError(`the script "${name}" would run around "${hit}"`);
    scripts[name] = command;
    changed = true;
  }
  if (!changed) return;
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";
  writeFileSync(path, `${JSON.stringify({ ...manifest, scripts }, null, indent)}\n`);
}

const listed = (manifest, name) =>
  manifest.dependencies?.[name] ?? manifest.devDependencies?.[name] ?? null;

/** One pnpm call: a workspace's packages of one kind that its manifest doesn't list yet. */
function addToPlace({ root, place, kind, packages, pnpm }) {
  const dir = join(root, place);
  const manifest = readManifest(join(dir, "package.json"));
  const names = packages
    .filter((p) => p.kind === kind && listed(manifest, p.name) === null)
    .map((p) => p.name);
  if (names.length === 0) return;
  const atRoot = place === "." && existsSync(join(root, "pnpm-workspace.yaml"));
  const r = pnpm(dir, [
    "add",
    "--lockfile-only",
    "--ignore-scripts",
    "--ignore-pnpmfile",
    `--config.minimum-release-age=${COOLDOWN_MINUTES}`,
    kind === "dev" ? "--save-dev" : "--save-prod",
    ...(atRoot ? ["--workspace-root"] : []),
    ...names,
  ]);
  if (!r.ok) throw new PackagesError(`${names.join(", ")}: ${pnpmReason(r.out)}`);
  const after = readManifest(join(dir, "package.json"));
  const odd = names.find((n) => !VERSION.test(listed(after, n) ?? ""));
  if (odd) throw new PackagesError(`${odd} didn't resolve to a plain version from npm's registry`);
}

/**
 * Adds the packages in the project checkout: pnpm resolves versions into the manifests and the
 * lockfile and runs no script or hook of a package or the project. Returns the changed files.
 */
export function resolvePackages({ root, packages, pnpm = runPnpm }) {
  const places = [...new Set(packages.map((p) => p.workspace))];
  checkProject(root, places, pnpm);
  for (const p of packages) {
    if (!isPlainFile(root, manifestOf(p)))
      throw new PackagesError(`${p.name}: ${p.workspace} has no package.json in the repo`);
  }
  for (const place of places) {
    const here = packages.filter((p) => p.workspace === place);
    for (const kind of ["runtime", "dev"]) addToPlace({ root, place, kind, packages: here, pnpm });
    addScripts(join(root, place, "package.json"), here);
  }
  const outside = pnpmOffenders(readFileSync(join(root, LOCKFILE), "utf8"));
  if (outside.length > 0)
    throw new PackagesError(
      `the lockfile has a source outside the npm registry (${outside.slice(0, 3).join("; ")})`,
    );
  // node_modules is pnpm's working folder: never handed over, so never judged.
  const changed = git(root, ["status", "--porcelain", "-z", "--untracked-files=all"])
    .split("\0")
    .filter(Boolean)
    .map((l) => l.slice(3))
    .filter((f) => !f.split("/").includes("node_modules"));
  const allowed = expectedFiles(packages);
  const stray = changed.filter((f) => !allowed.includes(f));
  if (stray.length > 0)
    throw new PackagesError(`adding them would also change ${stray.slice(0, 5).join(", ")}`);
  return changed;
}

/** `resolve`: the changed files and the commit they were resolved on, in `out`. */
function resolveJob(env) {
  const packages = parsePackages(env.PACKAGES);
  const baseSha = git(env.WORKSPACE, ["rev-parse", "HEAD"]);
  const files = resolvePackages({ root: env.WORKSPACE, packages });
  for (const f of files) {
    const to = join(env.OUT, "files", f);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, readFileSync(join(env.WORKSPACE, f)));
  }
  mkdirSync(env.OUT, { recursive: true });
  writeFileSync(join(env.OUT, "manifest.json"), JSON.stringify({ baseSha, files }));
  appendFileSync(env.GITHUB_OUTPUT, `base_sha=${baseSha}\n`);
  const names = packages.map((p) => p.name).join(", ");
  process.stdout.write(`Added ${names}: ${files.join(", ") || "no change"}.\n`);
}

/** The resolved result's manifest, its shape checked. */
function readResult(dir) {
  const m = isPlainFile(dir, "manifest.json") ? readManifest(join(dir, "manifest.json")) : null;
  if (!/^[0-9a-f]{40}$/.test(m?.baseSha ?? "") || !Array.isArray(m.files))
    throw new PackagesError("the package job's result is unreadable");
  return m;
}

/** Writes the resolved files over the agent job's checkout, before the agent. */
export function applyPackages({ root, dir, packages, head }) {
  const { baseSha, files } = readResult(dir);
  if (baseSha !== head)
    throw new PackagesError(`resolved on ${baseSha}, but the build starts from ${head}`);
  const allowed = expectedFiles(packages);
  for (const f of files) {
    if (!allowed.includes(f)) throw new PackagesError(`unexpected file ${String(f).slice(0, 200)}`);
    if (!isPlainFile(join(dir, "files"), f) || !isPlainFile(root, f))
      throw new PackagesError(`${f} isn't a plain file`);
  }
  for (const f of files) writeFileSync(join(root, f), readFileSync(join(dir, "files", f)));
  return files;
}

/** The applied files the agent changed or removed: the PR must carry what the job resolved. */
export function changedFiles({ root, dir }) {
  return readResult(dir).files.filter(
    (f) =>
      !isPlainFile(root, f) ||
      !readFileSync(join(root, f)).equals(readFileSync(join(dir, "files", f))),
  );
}

/** One log- and output-safe line: npm's words can hold newlines or `::`. */
const oneLine = (text) =>
  String(text).replace(/\s+/g, " ").replace(/::/g, ": :").slice(0, REASON_MAX);

function main() {
  const [command] = process.argv.slice(2);
  const env = process.env;
  try {
    if (command === "resolve") resolveJob(env);
    else if (command === "apply") {
      const files = applyPackages({
        root: env.WORKSPACE,
        dir: env.DEPS,
        packages: parsePackages(env.PACKAGES),
        head: git(env.WORKSPACE, ["rev-parse", "HEAD"]),
      });
      process.stdout.write(`Applied ${files.join(", ") || "no file"}.\n`);
    } else if (command === "check") {
      const changed = changedFiles({ root: env.WORKSPACE, dir: env.DEPS });
      for (const f of changed) process.stdout.write(`${f}\n`);
    } else throw new Error("usage: executor-deps.mjs resolve | apply | check");
  } catch (err) {
    const reason = oneLine(err.message);
    process.stdout.write(`::error title=claude-executor::${reason}\n`);
    if (command === "resolve" && env.GITHUB_OUTPUT)
      appendFileSync(env.GITHUB_OUTPUT, `error=${reason}\n`);
    process.exitCode = 1;
  }
}

// Real paths on both sides: a checkout under a symlinked temp directory still runs main().
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
