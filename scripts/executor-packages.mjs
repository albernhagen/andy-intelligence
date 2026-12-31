#!/usr/bin/env node
// Resolves the packages a stopped build named (AI-1435, ADR-0706), run from the platform checkout,
// never the project's. It runs in the executor's `packages` job, which holds no model credential,
// no OIDC token and no write token. The names are an agent's words: they are checked here again.
// pnpm then picks each version (the newest at least 7 days old) with package scripts and pnpmfile
// hooks off, so no package or project code runs. A package.json script the build named with a
// package (AI-1455, ADR-0732) is then written into the file as text, never run. The control plane
// checks the files once more before it opens the pull request (packages/domain/src/packages-check.ts).
//
// Usage: executor-packages.mjs names | add
//   names: env REPORT (the agent's report JSON). Prints the packages to resolve as JSON, `[]` when
//     the build didn't stop for any.
//   add: env PACKAGES (that JSON), WORKSPACE (the project checkout, on the default branch), OUT
//     (the file to write: {baseSha, files: [{path, content}]}), ERROR_FILE.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pnpmOffenders } from "./lockfile-sources.mjs";

/** The 7-day cooldown Dependabot already uses, in minutes (pnpm's `minimumReleaseAge`). */
export const RELEASE_AGE_MINUTES = 7 * 24 * 60;
/** Same cap as `PACKAGE_LIMITS` in the contracts (ADR-0028). */
export const MAX_PACKAGES = 5;
export const LOCKFILE = "pnpm-lock.yaml";
/** The first pnpm whose release-age wait can leave out exact versions (`lockedVersions`). */
export const MIN_PNPM = [10, 19, 0];

/** One `pnpm add` reads package metadata only; one that hangs is stopped and reported. */
const PNPM_TIMEOUT_MS = 180_000;

const NAME = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const WORKSPACE = /^(\.|[A-Za-z0-9_@][A-Za-z0-9._@-]*(\/[A-Za-z0-9_@][A-Za-z0-9._@-]*)*)$/;
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const SCRIPT_NAME = /^[A-Za-z][A-Za-z0-9:._-]*$/;
/** One line of printable ASCII, no backtick: `PackageScriptCommand` in the contracts. */
const SCRIPT_COMMAND = /^[!-_a-~]([ -_a-~]*[!-_a-~])?$/;
/** Same list as `INSTALL_HOOKS` in the contracts. */
export const INSTALL_HOOKS = [
  "pnpm:devPreinstall",
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
  "prepublish",
  "prepublishOnly",
  "prepack",
  "postpack",
  "publish",
  "postpublish",
  "preuninstall",
  "uninstall",
  "postuninstall",
  "dependencies",
];
const DEPENDENCY_LISTS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

/** The script a build named with package `pkg`, checked; null when it named none. */
function parseScript(script, pkg) {
  if (script === undefined || script === null) return null;
  const { name, command } = script;
  if (typeof name !== "string" || name.length > 60 || !SCRIPT_NAME.test(name)) {
    throw new Error(`"${String(name).slice(0, 80)}" (for ${pkg}) isn't a package.json script name`);
  }
  if (INSTALL_HOOKS.includes(name)) {
    throw new Error(
      `the build asked for the package.json script "${name}", an install hook: it would run by itself, so the platform never adds one`,
    );
  }
  if (typeof command !== "string" || command.length > 300 || !SCRIPT_COMMAND.test(command)) {
    throw new Error(
      `the command of the package.json script "${name}" isn't one line of plain text of at most 300 characters, without backticks`,
    );
  }
  return { name, command };
}

/** The packages, checked (untrusted until now); throws with the reason. */
export function parsePackages(json) {
  let list;
  try {
    list = JSON.parse(json ?? "");
  } catch {
    throw new Error("the packages aren't JSON");
  }
  if (!Array.isArray(list) || list.length === 0) throw new Error("no packages to add");
  if (list.length > MAX_PACKAGES) {
    throw new Error(`${list.length} packages; the cap is ${MAX_PACKAGES} per build`);
  }
  const seen = new Set();
  const scripts = new Set();
  return list.map((p) => {
    const { name, kind, workspace } = p ?? {};
    if (typeof name !== "string" || name.length > 214 || !NAME.test(name)) {
      throw new Error(`"${String(name).slice(0, 80)}" isn't an npm package name`);
    }
    if (kind !== "runtime" && kind !== "dev") {
      throw new Error(`the build didn't say whether ${name} is a runtime or dev package`);
    }
    if (
      typeof workspace !== "string" ||
      workspace.length > 300 ||
      !WORKSPACE.test(workspace) ||
      workspace.split("/").includes("..")
    ) {
      throw new Error(`the build didn't say which workspace of the repo needs ${name}`);
    }
    if (seen.has(name)) throw new Error(`${name} is named twice`);
    seen.add(name);
    const script = parseScript(p.script, name);
    if (!script) return { name, kind, workspace };
    const at = `${workspace}\0${script.name}`;
    if (scripts.has(at)) {
      throw new Error(`the package.json script "${script.name}" is named with two packages`);
    }
    scripts.add(at);
    return { name, kind, workspace, script };
  });
}

/**
 * The packages a finished build stopped for: each name in `neededPackages`, with the kind,
 * workspace and script its plan gives. A name its plan doesn't describe is kept without them, so
 * `add` refuses it with a reason the ticket shows. Empty for every other report.
 */
export function neededPackages(reportJson) {
  let report;
  try {
    report = JSON.parse(reportJson ?? "");
  } catch {
    return [];
  }
  const output = report?.status === "succeeded" ? report.output : null;
  const needed = Array.isArray(output?.neededPackages) ? output.neededPackages : [];
  const planned = Array.isArray(output?.plan?.packages) ? output.plan.packages : [];
  // One past the cap, so `add` refuses a longer list with a reason.
  return needed.slice(0, MAX_PACKAGES + 1).map((name) => {
    const plan = planned.find((p) => p?.name === name);
    const cut = (v) => String(v ?? "").slice(0, 301);
    const script = plan?.script
      ? { script: { name: cut(plan.script.name), command: cut(plan.script.command) } }
      : {};
    return { name: cut(name), kind: cut(plan?.kind), workspace: cut(plan?.workspace), ...script };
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
 * What the default branch's lockfile already has, as `name@1.0.0 || 1.1.0`. pnpm checks the whole
 * lockfile against the wait, so one locked version younger than 7 days (a security update, say)
 * would refuse every add. Only these exact versions are left out: they are already merged.
 */
export function lockedVersions(lockfile) {
  const lines = lockfile.split("\n");
  const start = lines.indexOf("packages:");
  const byName = new Map();
  for (const line of start < 0 ? [] : lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const [, name, version] = /^ {2}'?((?:@[^@/]+\/)?[^@/']+)@([^:'()]+)'?:/.exec(line) ?? [];
    if (!name || !NAME.test(name) || !EXACT.test(version)) continue;
    byName.set(name, [...(byName.get(name) ?? []), version]);
  }
  return [...byName].map(([name, versions]) => `${name}@${versions.join(" || ")}`);
}

/**
 * The pnpm commands, one per workspace and kind, in a fixed order. Names are checked, so none
 * starts with `-`; every safety flag is explicit, whatever the project's .npmrc says.
 */
export function addCommands(packages, isWorkspace, locked = []) {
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
        kind === "dev" ? "--save-dev" : "--save-prod",
        ...(workspace === "." && isWorkspace ? ["--workspace-root"] : []),
        "--save-exact",
        "--lockfile-only",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        `--config.minimum-release-age=${RELEASE_AGE_MINUTES}`,
        // pnpm reads a flag given once as text, not a list, so a lone entry would be ignored.
        ...(locked.length === 1 ? [...locked, ...locked] : locked).map(
          (entry) => `--config.minimum-release-age-exclude=${entry}`,
        ),
        "--",
        ...names,
      ];
    });
}

/** Throws unless `rel` is a real directory inside `root` holding a package.json (no symlinks). */
function checkWorkspaceDir(root, rel) {
  let real;
  try {
    real = realpathSync(join(root, rel));
  } catch {
    throw new Error(`${rel} isn't on the default branch yet, so no package can be added to it`);
  }
  if (relative(realpathSync(root), real).split(sep).join("/") !== (rel === "." ? "" : rel)) {
    throw new Error(`${rel} is outside the repo or behind a symlink`);
  }
  const manifest = join(root, manifestOf(rel));
  if (!existsSync(manifest) || !lstatSync(manifest).isFile()) {
    throw new Error(`${rel} has no package.json`);
  }
}

const readManifest = (root, workspace) =>
  JSON.parse(readFileSync(join(root, manifestOf(workspace)), "utf8"));

/**
 * The packages their workspace doesn't list yet; throws when there are none left to add, or when a
 * listed one's script is missing.
 */
export function missingPackages(root, packages) {
  const missing = packages.filter((p) => {
    const manifest = readManifest(root, p.workspace);
    return !DEPENDENCY_LISTS.some((list) => Object.hasOwn(manifest[list] ?? {}, p.name));
  });
  checkListedPackages(root, packages, missing);
  if (missing.length === 0) {
    const names = packages.map((p) => p.name).join(", ");
    throw new Error(`the default branch already has ${names}; start the build again`);
  }
  return missing;
}

/**
 * Throws when a package the repo already lists comes with a script it lacks. The platform adds a
 * script only with a new package, and a restarted build would ask for the same one again.
 */
function checkListedPackages(root, named, missing) {
  for (const p of named) {
    if (!p.script || missing.includes(p)) continue;
    if (Object.hasOwn(readManifest(root, p.workspace).scripts ?? {}, p.script.name)) continue;
    throw new Error(
      `the default branch already has ${p.name} but no script "${p.script.name}", and the platform adds a script only with a new package: add the script to ${manifestOf(p.workspace)} by hand, then start the build again`,
    );
  }
}

/**
 * Throws when a named script can't go into its workspace's package.json: the name is taken, or it
 * is the `pre` or `post` of a script there, which would run it by itself.
 */
function checkNewScripts(root, packages) {
  const scripted = packages.filter((p) => p.script);
  for (const { workspace, script } of scripted) {
    const file = manifestOf(workspace);
    const existing = readManifest(root, workspace).scripts ?? {};
    if (Object.hasOwn(existing, script.name)) {
      throw new Error(
        `${file} already has a script "${script.name}", and the platform changes none`,
      );
    }
    const added = scripted.filter((p) => p.workspace === workspace).map((p) => p.script.name);
    const other = /^(?:pre|post)(.+)$/.exec(script.name)?.[1];
    if (other && (Object.hasOwn(existing, other) || added.includes(other))) {
      throw new Error(`the script "${script.name}" would run by itself with "${other}" of ${file}`);
    }
  }
}

/** Writes the named scripts into their package.json as text, in the file's own indentation. */
function writeScripts(root, packages) {
  for (const { workspace, script } of packages) {
    if (!script) continue;
    const path = join(root, manifestOf(workspace));
    const text = readFileSync(path, "utf8");
    const manifest = JSON.parse(text);
    manifest.scripts = { ...manifest.scripts, [script.name]: script.command };
    const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? "";
    writeFileSync(path, JSON.stringify(manifest, null, indent) + (text.endsWith("\n") ? "\n" : ""));
  }
}

/** Repo-relative paths git reports as changed or new, sorted. */
export function changedFiles(root) {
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

/** Throws unless each package is in its workspace's list for its kind, at one exact version. */
export function checkManifests(root, packages) {
  for (const p of packages) {
    const manifest = readManifest(root, p.workspace);
    const list = p.kind === "dev" ? manifest.devDependencies : manifest.dependencies;
    if (!EXACT.test(list?.[p.name] ?? "")) {
      throw new Error(`${p.name} has no exact version in ${manifestOf(p.workspace)}`);
    }
  }
}

/**
 * Runs pnpm, echoing its output; on failure throws with pnpm's own reason (its last `ERR_PNPM`
 * line, else its last line), which the ticket shows. Registry text: data, capped.
 */
export function runPnpm(args, opts, spawn = spawnSync) {
  const r = spawn("pnpm", args, {
    ...opts,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: PNPM_TIMEOUT_MS,
  });
  const output = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  process.stdout.write(output.replace(/::/g, ": :"));
  if (r.status === 0) return;
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const reason =
    lines.findLast((l) => l.includes("ERR_PNPM")) ?? lines.at(-1) ?? String(r.error ?? "");
  const names = args.slice(args.indexOf("--") + 1);
  throw new Error(`pnpm couldn't add ${names.join(", ")}: ${reason.slice(0, 200)}`);
}

/** Throws unless pnpm `version` (e.g. "10.28.0") enforces the release-age cooldown. */
export function checkPnpmVersion(version) {
  const parts = String(version).trim().split(".").map(Number);
  if (parts.length < 3 || parts.some((n) => !Number.isInteger(n))) {
    throw new Error(`can't read the pnpm version ("${String(version).trim().slice(0, 40)}")`);
  }
  const at = parts.findIndex((n, i) => n !== MIN_PNPM[i]);
  if (at >= 0 && parts[at] < MIN_PNPM[at]) {
    throw new Error(
      `pnpm ${parts.join(".")} can't enforce the 7-day wait; the project's packageManager needs pnpm ${MIN_PNPM.join(".")} or later`,
    );
  }
}

/** The project's own text of a settings file; "" when it has none. */
function settingsText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return "";
    throw err;
  }
}

/**
 * Throws if the project's pnpm settings exempt packages from the wait (a
 * `minimumReleaseAgeExclude` list): every package waits the 7 days or none is added.
 */
export function checkNoCooldownExemptions(root) {
  for (const file of ["pnpm-workspace.yaml", ".npmrc", "package.json"]) {
    if (/minimum-?release-?age-?exclude/i.test(settingsText(join(root, file)))) {
      throw new Error(`${file} exempts packages from the 7-day wait, so none is added on its own`);
    }
  }
}

/** Throws unless every package the lockfile names comes from the registry with a hash. */
function checkLockfileSources(root) {
  const offenders = pnpmOffenders(readFileSync(join(root, LOCKFILE), "utf8"));
  if (offenders.length > 0) {
    throw new Error(
      `the lockfile has packages from outside the npm registry: ${offenders.slice(0, 3).join("; ")}`,
    );
  }
}

/**
 * Adds the packages, and the scripts named with them, in `workspace`; returns the changed files
 * with the commit they sit on.
 */
export function add({ packagesJson, workspace, run = runPnpm, pnpmVersion }) {
  const named = parsePackages(packagesJson);
  if (!existsSync(join(workspace, LOCKFILE))) {
    throw new Error(`the repo has no ${LOCKFILE}: only pnpm projects get packages added`);
  }
  for (const dir of new Set(named.map((p) => p.workspace))) checkWorkspaceDir(workspace, dir);
  const packages = missingPackages(workspace, named);
  checkNewScripts(workspace, packages);
  // No credential exists in this job; the env is still kept to what pnpm needs.
  const env = { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", CI: "true" };
  checkPnpmVersion(
    pnpmVersion ?? execFileSync("pnpm", ["--version"], { cwd: workspace, env, encoding: "utf8" }),
  );
  checkNoCooldownExemptions(workspace);
  const isWorkspace = existsSync(join(workspace, "pnpm-workspace.yaml"));
  const locked = lockedVersions(readFileSync(join(workspace, LOCKFILE), "utf8"));
  for (const args of addCommands(packages, isWorkspace, locked)) {
    process.stdout.write(`pnpm add ${args.slice(args.indexOf("--") + 1).join(" ")}\n`);
    run(args, { cwd: workspace, env });
  }
  // After the last pnpm command: only git reads follow, so nothing here can run a script.
  writeScripts(workspace, packages);
  const expected = expectedFiles(packages);
  const changed = changedFiles(workspace);
  const extra = changed.filter((f) => !expected.includes(f));
  const missing = expected.filter((f) => !changed.includes(f));
  if (extra.length > 0) throw new Error(`pnpm changed files it may not: ${extra.join(", ")}`);
  if (missing.length > 0) throw new Error(`pnpm left ${missing.join(", ")} unchanged`);
  checkManifests(workspace, packages);
  checkLockfileSources(workspace);
  const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" });
  return {
    baseSha: baseSha.trim(),
    files: expected.map((path) => ({
      path,
      content: readFileSync(join(workspace, path), "utf8"),
    })),
  };
}

function main() {
  const [command] = process.argv.slice(2);
  const { REPORT, PACKAGES, WORKSPACE: root, OUT, ERROR_FILE } = process.env;
  try {
    if (command === "names") {
      process.stdout.write(JSON.stringify(neededPackages(REPORT)));
    } else if (command === "add") {
      const result = add({ packagesJson: PACKAGES, workspace: root });
      writeFileSync(OUT, JSON.stringify(result));
      process.stdout.write(`Resolved: ${result.files.map((f) => f.path).join(", ")}\n`);
    } else {
      throw new Error("usage: executor-packages.mjs names | add");
    }
  } catch (err) {
    failWith(err, ERROR_FILE);
  }
}

/** Ends the script with one line, last: the workflow sends it on, and the ticket shows it. */
export function failWith(err, errorFile) {
  const reason = String(err?.message ?? err)
    .replace(/\s+/g, " ")
    .replace(/::/g, ": :")
    .slice(0, 300);
  process.stderr.write(`${reason}\n`);
  if (errorFile) writeFileSync(errorFile, reason);
  process.exit(1);
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  main();
}
