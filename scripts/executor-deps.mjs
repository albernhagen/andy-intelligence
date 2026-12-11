#!/usr/bin/env node
// The trusted install of a build's plan-named packages (AI-386, ADR-0156), run from the platform
// checkout, never the project's. `add` runs in the executor's `deps` job, which holds no model
// credential, no OIDC token and no write token; `apply` runs in the `agent` job before the
// sandboxed agent starts. The sandbox stays as it was: the agent can't install anything itself.
//
// Usage: executor-deps.mjs add | apply
//   add: env PACKAGES (the run context's `packages`, JSON), WORKSPACE (the project checkout),
//     OUT (an empty directory). Re-checks every package, then per workspace and kind runs
//     `pnpm add --lockfile-only` with install scripts and pnpmfile hooks off and a 7-day
//     release-age cooldown, so pnpm picks the newest version at least 7 days old and no package
//     code runs. A workspace dir missing at the base commit is created first with a minimal
//     package.json (AI-773), if a pnpm-workspace.yaml glob matches it and no part of its path is
//     a symlink. Refuses any change but the named workspaces' package.json and pnpm-lock.yaml,
//     then copies those files to OUT with the commit they were made on (`base.sha`) and the dirs
//     it created (`created.json`).
//   apply: env PACKAGES, WORKSPACE, IN (the downloaded `add` output), HEAD_SHA (the agent's
//     checkout). Refuses unless IN was made on HEAD_SHA and holds exactly the expected regular
//     files, each named package is in its package.json, and only the dirs `created.json` names
//     are missing from the checkout; then creates those and copies the files in.
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pnpmOffenders } from "./lockfile-sources.mjs";

/** The 7-day cooldown Dependabot already uses, in minutes (pnpm's `minimumReleaseAge`). */
export const RELEASE_AGE_MINUTES = 7 * 24 * 60;
/** Same caps as the plan schema (`PACKAGE_LIMITS`, ADR-0028). */
export const MAX_PACKAGES = 5;
/** A manifest or lockfile bigger than this is refused (the change cap is 5 MB). */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const LOCKFILE = "pnpm-lock.yaml";
/** The first pnpm that knows `minimumReleaseAge`; an older one ignores the flag (no cooldown). */
export const MIN_PNPM = [10, 16, 0];

const NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const WORKSPACE = /^(\.|[A-Za-z0-9_@][A-Za-z0-9._@-]*(\/[A-Za-z0-9_@][A-Za-z0-9._@-]*)*)$/;

/** The packages, checked again here (untrusted until now); throws with the reason. */
export function parsePackages(json) {
  let list;
  try {
    list = JSON.parse(json ?? "");
  } catch {
    throw new Error("the packages aren't JSON");
  }
  if (!Array.isArray(list) || list.length === 0) throw new Error("no packages to install");
  if (list.length > MAX_PACKAGES) {
    throw new Error(`${list.length} packages; the cap is ${MAX_PACKAGES} per ticket`);
  }
  const seen = new Set();
  return list.map((p) => {
    const { name, kind, workspace } = p ?? {};
    if (typeof name !== "string" || name.length > 214 || !NAME.test(name)) {
      throw new Error(`"${String(name).slice(0, 80)}" isn't an npm package name`);
    }
    if (kind !== "runtime" && kind !== "dev")
      throw new Error(`${name}: kind must be runtime or dev`);
    if (
      typeof workspace !== "string" ||
      workspace.length > 300 ||
      !WORKSPACE.test(workspace) ||
      workspace.split("/").includes("..")
    ) {
      throw new Error(
        `${name}: "${String(workspace).slice(0, 80)}" isn't a repo-relative directory`,
      );
    }
    if (seen.has(name)) throw new Error(`${name} is named twice`);
    seen.add(name);
    return { name, kind, workspace };
  });
}

/** The manifest path of a workspace, repo-relative. */
export const manifestOf = (workspace) =>
  workspace === "." ? "package.json" : `${workspace}/package.json`;

/** The files `add` may change: each named workspace's package.json and the lockfile. */
export function expectedFiles(packages) {
  return [...new Set(packages.map((p) => manifestOf(p.workspace))), LOCKFILE].sort();
}

/**
 * The pnpm commands, one per workspace and kind, in a fixed order. Names are checked, so none
 * starts with `-`; every safety flag is explicit, whatever the project's .npmrc says.
 */
export function addCommands(packages, isWorkspace) {
  const groups = new Map();
  for (const p of packages) {
    const key = `${p.workspace}\0${p.kind}`;
    groups.set(key, [...(groups.get(key) ?? []), p.name]);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, names]) => {
      const [workspace, kind] = key.split("\0");
      return [
        "--dir",
        workspace,
        "add",
        ...(kind === "dev" ? ["--save-dev"] : []),
        ...(workspace === "." && isWorkspace ? ["--workspace-root"] : []),
        "--lockfile-only",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        `--config.minimum-release-age=${RELEASE_AGE_MINUTES}`,
        ...names,
      ];
    });
}

/**
 * The `packages` globs of a pnpm-workspace.yaml (block or flow list). A small reader, not a YAML
 * parser: this script runs from a sparse platform checkout with no node_modules.
 */
export function workspaceGlobs(text) {
  const lines = String(text).split("\n");
  const at = lines.findIndex((l) => /^packages\s*:/.test(l));
  if (at < 0) return [];
  const unquote = (s) => s.trim().replace(/^(['"])(.*)\1$/, "$2");
  const flow = lines[at]
    .replace(/^packages\s*:/, "")
    .replace(/\s+#.*$/, "")
    .trim();
  if (flow.startsWith("[")) {
    return flow
      .replace(/^\[|\]$/g, "")
      .split(",")
      .map(unquote)
      .filter(Boolean);
  }
  const globs = [];
  for (const line of lines.slice(at + 1)) {
    if (/^[^\s#-]/.test(line)) break; // the next top-level key
    const item = /^\s*-\s+(.*)$/.exec(line.replace(/\s+#.*$/, ""));
    if (item) globs.push(unquote(item[1]));
  }
  return globs.filter(Boolean);
}

/** A pnpm workspace glob as a regex: `*` and `?` stay in one path segment, `**` spans any. */
function globRegex(glob) {
  const source = glob
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .split("/")
    .map((seg) =>
      seg === "**"
        ? "\0"
        : seg
            .replace(/[.+^${}()|[\]\\]/g, "\\$&")
            .replace(/\*/g, "[^/]*")
            .replace(/\?/g, "[^/]"),
    )
    .join("/")
    .split("\0/")
    .join("(?:[^/]+/)*")
    .split("/\0")
    .join("(?:/[^/]+)*")
    .split("\0")
    .join(".*");
  return new RegExp(`^${source}$`);
}

/** True when `dir` matches a positive glob and no `!` glob, as pnpm decides its workspaces. */
export function matchesWorkspaceGlobs(dir, globs) {
  const test = (g) => globRegex(g).test(dir);
  return (
    globs.some((g) => !g.startsWith("!") && test(g)) &&
    !globs.some((g) => g.startsWith("!") && test(g.slice(1)))
  );
}

/** The record of the workspace dirs `add` created, in its output (AI-773). */
export const CREATED = "created.json";
/** The fields a created workspace's package.json may hold once its packages are added. */
const NEW_MANIFEST_FIELDS = ["name", "private", "dependencies", "devDependencies"];

/** True when anything (a broken symlink too) is at `path`. */
function present(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Throws unless `rel`, a workspace dir that doesn't exist, may be created: the repo's
 * pnpm-workspace.yaml has a glob matching it, its folder name is a package name, and every
 * part of its path that does exist is a real directory (no symlink, so it stays in the repo).
 */
function checkNewWorkspace(root, rel) {
  const glob = rel.includes("/") ? `${rel.slice(0, rel.lastIndexOf("/"))}/*` : rel;
  const config = join(root, "pnpm-workspace.yaml");
  if (!present(config) || !lstatSync(config).isFile()) {
    throw new Error(
      `${rel} doesn't exist and there's no pnpm-workspace.yaml to make it a workspace; add one with a packages glob such as ${glob} before the build`,
    );
  }
  if (!matchesWorkspaceGlobs(rel, workspaceGlobs(readFileSync(config, "utf8")))) {
    throw new Error(
      `${rel} doesn't exist and no pnpm-workspace.yaml packages glob matches it (such as ${glob}); add one before the build`,
    );
  }
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  if (!NAME.test(name)) {
    throw new Error(
      `${rel}: "${name}" isn't an npm package name, so its package.json can't be made`,
    );
  }
  let path = root;
  for (const part of rel.split("/")) {
    path = join(path, part);
    if (!present(path)) break;
    const shown = relative(root, path);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`${rel}: ${shown} is a symlink`);
    if (!stat.isDirectory()) throw new Error(`${rel}: ${shown} isn't a directory`);
  }
}

/** Throws unless a created workspace's manifest holds only its name, `private` and packages. */
function checkNewManifest(dir, rel) {
  const file = manifestOf(rel);
  const manifest = JSON.parse(readFileSync(join(dir, file), "utf8"));
  const extra = Object.keys(manifest ?? {}).filter((k) => !NEW_MANIFEST_FIELDS.includes(k));
  if (extra.length > 0) {
    throw new Error(`${file} has fields a new workspace may not: ${extra.join(", ")}`);
  }
  if (manifest.name !== rel.slice(rel.lastIndexOf("/") + 1) || manifest.private !== true) {
    throw new Error(`${file} isn't the minimal manifest of a new workspace`);
  }
}

/** Throws unless `rel` is a real directory inside `root` holding a package.json (no symlinks). */
function checkWorkspaceDir(root, rel) {
  const dir = join(root, rel);
  let real;
  try {
    real = realpathSync(dir);
  } catch {
    throw new Error(`${rel} doesn't exist`);
  }
  const inside = relative(realpathSync(root), real);
  if (inside.startsWith("..") || inside.split(sep).includes("..")) {
    throw new Error(`${rel} is outside the repo`);
  }
  const manifest = join(root, manifestOf(rel));
  if (!existsSync(manifest) || !lstatSync(manifest).isFile()) {
    throw new Error(`${rel} has no package.json`);
  }
}

/** Repo-relative paths git reports as changed or new, sorted. */
function changedFiles(root) {
  const out = execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
    { cwd: root, encoding: "utf8" },
  );
  return out
    .split("\0")
    .filter(Boolean)
    .map((line) => line.slice(3))
    .sort();
}

/**
 * Throws unless `actual` is exactly `expected` (`subset`: may also miss some, e.g. a package
 * already in its manifest leaves the files as they were).
 */
export function checkFileSet(actual, expected, what, subset = false) {
  const extra = actual.filter((f) => !expected.includes(f));
  const missing = subset ? [] : expected.filter((f) => !actual.includes(f));
  if (extra.length > 0) throw new Error(`${what} changed files it may not: ${extra.join(", ")}`);
  if (missing.length > 0) throw new Error(`${what} is missing ${missing.join(", ")}`);
}

/** Throws unless each package is in its workspace manifest, under the right kind. */
export function checkManifests(dir, packages) {
  for (const p of packages) {
    const manifest = JSON.parse(readFileSync(join(dir, manifestOf(p.workspace)), "utf8"));
    const section = p.kind === "dev" ? manifest.devDependencies : manifest.dependencies;
    if (!section || typeof section[p.name] !== "string") {
      throw new Error(`${p.name} isn't in ${manifestOf(p.workspace)} after the install`);
    }
  }
}

/** Every regular file under `dir`, repo-relative; throws on a symlink or anything else. */
function filesUnder(dir, prefix = "") {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) return filesUnder(join(dir, e.name), rel);
    if (!e.isFile()) throw new Error(`${rel} isn't a regular file`);
    return [rel];
  });
}

/**
 * Runs pnpm, echoing its output; on failure throws with pnpm's own reason (its last `ERR_PNPM`
 * line, else its last line), which the ticket shows. Registry text: data, capped.
 */
export function runPnpm(args, opts, spawn = spawnSync) {
  const r = spawn("pnpm", args, { ...opts, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  process.stdout.write(output);
  if (r.status === 0) return;
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const reason =
    lines.findLast((l) => l.includes("ERR_PNPM")) ?? lines.at(-1) ?? String(r.error ?? "");
  const names = args.slice(args.indexOf("--config.minimum-release-age=" + RELEASE_AGE_MINUTES) + 1);
  throw new Error(`pnpm couldn't add ${names.join(", ")}: ${reason.slice(0, 200)}`);
}

/** Throws unless pnpm `version` (e.g. "10.28.0") enforces the release-age cooldown. */
export function checkPnpmVersion(version) {
  const parts = String(version).trim().split(".").map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isInteger(n))) {
    throw new Error(`can't read the pnpm version ("${String(version).trim().slice(0, 40)}")`);
  }
  const newer = parts.findIndex((n, i) => n !== MIN_PNPM[i]);
  if (newer >= 0 && parts[newer] < MIN_PNPM[newer]) {
    throw new Error(
      `pnpm ${parts.join(".")} can't enforce the 7-day cooldown; the project's packageManager needs pnpm ${MIN_PNPM.join(".")} or later`,
    );
  }
}

/**
 * Throws if the project's pnpm settings exempt packages from the cooldown (a
 * `minimumReleaseAgeExclude` list in pnpm-workspace.yaml or `.npmrc`): the plan's packages
 * get the full cooldown or none are added.
 */
export function checkNoCooldownExemptions(root) {
  for (const file of ["pnpm-workspace.yaml", ".npmrc"]) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    if (/minimum-?release-?age-?exclude/i.test(readFileSync(path, "utf8"))) {
      throw new Error(
        `${file} exempts packages from the release-age cooldown; refusing to add any`,
      );
    }
  }
}

/**
 * Throws unless every package the lockfile resolves comes from the registry with an integrity
 * hash, so a plan package can't pull a git, tarball or directory dependency into the frozen
 * install that follows (the same rule as the CI lockfile-source check).
 */
export function checkLockfileSources(dir) {
  const offenders = pnpmOffenders(readFileSync(join(dir, LOCKFILE), "utf8"));
  if (offenders.length > 0) {
    throw new Error(
      `the lockfile resolves packages from outside the registry: ${offenders.slice(0, 3).join("; ")}`,
    );
  }
}

export function add({ packagesJson, workspace, out, run = runPnpm, pnpmVersion }) {
  const packages = parsePackages(packagesJson);
  const dirs = [...new Set(packages.map((p) => p.workspace))].sort();
  // AI-773: a workspace dir missing at the base commit is created here, before pnpm runs.
  const created = dirs.filter((dir) => !present(join(workspace, dir)));
  for (const dir of dirs) {
    if (created.includes(dir)) checkNewWorkspace(workspace, dir);
    else checkWorkspaceDir(workspace, dir);
  }
  const isWorkspace = existsSync(join(workspace, "pnpm-workspace.yaml"));
  // No model credential or token exists in this job; the env is still kept to what pnpm needs.
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", CI: "true" };
  checkPnpmVersion(
    pnpmVersion ?? execFileSync("pnpm", ["--version"], { cwd: workspace, env, encoding: "utf8" }),
  );
  checkNoCooldownExemptions(workspace);
  for (const dir of created) {
    mkdirSync(join(workspace, dir), { recursive: true });
    const name = dir.slice(dir.lastIndexOf("/") + 1);
    writeFileSync(
      join(workspace, manifestOf(dir)),
      `${JSON.stringify({ name, private: true }, null, 2)}\n`,
      { flag: "wx" },
    );
  }
  for (const args of addCommands(packages, isWorkspace)) {
    process.stdout.write(`pnpm ${args.join(" ")}\n`);
    run(args, { cwd: workspace, env });
  }
  const expected = expectedFiles(packages);
  checkFileSet(changedFiles(workspace), expected, "The install", true);
  checkManifests(workspace, packages);
  for (const dir of created) checkNewManifest(workspace, dir);
  checkLockfileSources(workspace);
  for (const file of expected) {
    mkdirSync(dirname(join(out, file)), { recursive: true });
    copyFileSync(join(workspace, file), join(out, file));
  }
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" });
  writeFileSync(join(out, "base.sha"), sha.trim());
  writeFileSync(join(out, CREATED), JSON.stringify(created));
  return expected;
}

/** The dirs `add` recorded as created; throws unless each is a distinct plan workspace. */
function readCreated(input, packages) {
  let list;
  try {
    list = JSON.parse(readFileSync(join(input, CREATED), "utf8"));
  } catch {
    throw new Error(`the resolved packages have no readable ${CREATED}`);
  }
  if (!Array.isArray(list)) throw new Error(`${CREATED} isn't a list`);
  const dirs = new Set(packages.map((p) => p.workspace).filter((w) => w !== "."));
  for (const dir of list) {
    if (typeof dir !== "string" || !dirs.has(dir)) {
      throw new Error(`${String(dir).slice(0, 80)} isn't a workspace the plan names`);
    }
  }
  if (new Set(list).size !== list.length) throw new Error(`${CREATED} names a dir twice`);
  return list;
}

export function apply({ packagesJson, workspace, input, headSha }) {
  const packages = parsePackages(packagesJson);
  const made = readFileSync(join(input, "base.sha"), "utf8").trim();
  if (!/^[0-9a-f]{40}$/.test(headSha ?? "") || made !== headSha) {
    throw new Error(
      `the packages were resolved on ${made.slice(0, 12)}, the build starts from ${String(headSha).slice(0, 12)}; start the build again`,
    );
  }
  const created = readCreated(input, packages);
  const expected = expectedFiles(packages);
  const files = filesUnder(input)
    .filter((f) => f !== "base.sha" && f !== CREATED)
    .sort();
  checkFileSet(files, expected, "The resolved packages");
  for (const file of files) {
    if (lstatSync(join(input, file)).size > MAX_FILE_BYTES) throw new Error(`${file} is too big`);
  }
  checkManifests(input, packages);
  for (const dir of created) checkNewManifest(input, dir);
  checkLockfileSources(input);
  // AI-773: only the dirs `add` recorded may be created; every other workspace must exist.
  for (const dir of [...new Set(packages.map((p) => p.workspace))]) {
    if (!created.includes(dir)) {
      checkWorkspaceDir(workspace, dir);
      continue;
    }
    if (present(join(workspace, dir))) {
      throw new Error(
        `${dir} already exists in the checkout, but the packages were resolved without it`,
      );
    }
    checkNewWorkspace(workspace, dir);
  }
  for (const dir of created) mkdirSync(join(workspace, dir), { recursive: true });
  for (const file of files) copyFileSync(join(input, file), join(workspace, file));
  return files;
}

function main() {
  const [command] = process.argv.slice(2);
  const { PACKAGES, WORKSPACE: root, OUT, IN, HEAD_SHA } = process.env;
  try {
    if (command === "add") {
      const files = add({ packagesJson: PACKAGES, workspace: root, out: OUT });
      process.stdout.write(`Resolved: ${files.join(", ")}\n`);
    } else if (command === "apply") {
      const files = apply({
        packagesJson: PACKAGES,
        workspace: root,
        input: IN,
        headSha: HEAD_SHA,
      });
      process.stdout.write(`Applied: ${files.join(", ")}\n`);
    } else {
      throw new Error("usage: executor-deps.mjs add | apply");
    }
  } catch (err) {
    // One line, last: the workflow reports it on the ticket.
    const reason = String(err?.message ?? err)
      .replace(/\s+/g, " ")
      .slice(0, 300);
    process.stderr.write(`${reason}\n`);
    if (process.env.ERROR_FILE) writeFileSync(process.env.ERROR_FILE, reason);
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
