#!/usr/bin/env node
// E2E scope (AI-490): what the baseline `e2e` check runs in a managed repo, and when it may skip.
// The check is carried to every managed repo; one with no Playwright config passes, naming why.
// The skip rule reads the repo's own web-app paths from `.github/e2e-paths` (one path per line,
// `#` comments): a PR that changes none of them, nor a shared install input, passes without
// running. No such file, or an empty one, means always run. A change to that file, the e2e
// workflow, a Playwright config, a spec or a config's folder always runs, so a PR can't skip its
// own gate. Anything unreadable runs.
//
// CLI: `node e2e-scope.mjs [<base-ref>]` in the repo's checkout. Prints `run=true|false`, a
// `reason=` line when it skips, a `fail=` line when the PR removes the suite, and one `dir=<folder>` line per Playwright config, for the action.
// An empty base ref (a push) always runs.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const PATHS_FILE = ".github/e2e-paths";
export const WORKFLOW_FILE = ".github/workflows/e2e.yml";
// Install inputs every app shares: a change here always runs.
export const SHARED_INPUTS = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".nvmrc",
]);

const CONFIG = /(^|\/)playwright\.config\.(ts|mts|cts|js|mjs|cjs)$/;

/** Folders holding a Playwright config ("." for the root), sorted, never under node_modules. */
export function playwrightDirs(files) {
  const dirs = new Set();
  for (const raw of files) {
    const f = raw.trim();
    if (!CONFIG.test(f) || f.split("/").includes("node_modules")) continue;
    const slash = f.lastIndexOf("/");
    dirs.add(slash === -1 ? "." : f.slice(0, slash));
  }
  return [...dirs].sort();
}

/** The web-app paths in `.github/e2e-paths`: one per line, `#` comments, trailing `/` dropped. */
export function parsePaths(text) {
  return text
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim().replace(/^\.\//, "").replace(/\/+$/, ""))
    .filter((p) => p !== "" && p !== ".");
}

/** True when `file` is one of `paths` or under one of them. */
export function underAny(file, paths) {
  return paths.some((p) => file === p || file.startsWith(`${p}/`));
}

// A test file anywhere (Playwright's default testMatch, `*.spec.*` or `*.test.*`), or anything in
// a top-level e2e/ or tests/ folder: editing one always runs.
const SPEC = /\.(spec|test)\.[cm]?[jt]sx?$/;
const TEST_DIRS = ["e2e", "tests"];

/**
 * True when `file` is part of the e2e suite itself: a Playwright config, a test file, anything in
 * a top-level e2e/ or tests/ folder, or anything under a config's folder (`dirs`; the root folder "." is left out, or nothing would ever skip).
 */
export function isSuiteFile(file, dirs = []) {
  if (CONFIG.test(file) || SPEC.test(file) || underAny(file, TEST_DIRS)) return true;
  return underAny(
    file,
    dirs.filter((d) => d !== "."),
  );
}

/** Why the e2e check may skip this change, or null when it must run. */
export function skipReason(changed, paths, dirs = []) {
  const files = changed.map((f) => f.trim()).filter((f) => f !== "");
  if (paths.length === 0 || files.length === 0) return null;
  if (files.some((f) => f === PATHS_FILE || f === WORKFLOW_FILE || SHARED_INPUTS.has(f))) {
    return null;
  }
  if (files.some((f) => underAny(f, paths) || isSuiteFile(f, dirs))) return null;
  return `no changed file is under the web-app paths in ${PATHS_FILE}`;
}

/**
 * The CLI's output. `io` reads the repo: `files()` its tracked files, `pathsText()` the paths
 * file (null when missing), `changed(baseRef)` the PR's changed files. Fails safe to running.
 */
export function scopeOutput(baseRef, io) {
  let dirs;
  try {
    dirs = playwrightDirs(io.files());
  } catch {
    return "run=true\ndir=.";
  }
  if (dirs.length === 0) {
    // A PR that removes the last config fails: the required check can't pass by deleting the
    // suite. An owner who means it merges with the ruleset's admin bypass.
    let removed;
    try {
      removed = Boolean(baseRef) && io.changed(baseRef).some((f) => CONFIG.test(f.trim()));
    } catch {
      removed = false;
    }
    return removed
      ? "run=false\nfail=this PR removes the repo's Playwright config; the repo owner merges it with admin bypass if that is meant"
      : "run=false\nreason=no Playwright config in this repo";
  }
  const lines = dirs.map((d) => `dir=${d}`);
  let reason = null;
  if (baseRef) {
    try {
      reason = skipReason(io.changed(baseRef), parsePaths(io.pathsText() ?? ""), dirs);
    } catch {
      reason = null;
    }
  }
  return [reason === null ? "run=true" : `run=false\nreason=${reason}`, ...lines].join("\n");
}

const git = (args) =>
  execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).split("\n");

/** Reads the paths file once; a missing file is null, any other error throws. */
function readPathsFile() {
  try {
    return readFileSync(PATHS_FILE, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = scopeOutput(process.argv[2] ?? "", {
    files: () => git(["ls-files"]),
    pathsText: readPathsFile,
    changed: (base) => git(["diff", "--name-only", "--no-renames", base, "HEAD"]),
  });
  process.stdout.write(`${out}\n`);
}
