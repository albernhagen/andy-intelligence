#!/usr/bin/env node
// The build's deletions outside the sandbox (AI-655, ADR-0235). Claude Code's sandbox keeps some
// paths read-only (IDE folders such as `.idea/` and `.vscode/`), so the agent can't delete them
// itself; it lists them in its result's `deletePaths` instead. The agent job runs this after the
// agent and before the change is collected, from the platform checkout, so the deletions ship in
// the change (its deleted-files list, AI-652) and the publish job checks them like any other change.
//
// Usage: executor-delete.mjs
//   env EXECUTION_FILE (the agent's SDK message log), WORKSPACE (the hostile checkout),
//   GIT_DIR (the pre-agent copy of .git), PROFILE (the platform's profile.json), GITHUB_OUTPUT.
//   Writes `deleted` (a count) or `error` (one line). Deletes nothing unless every listed path is
//   valid, tracked at the agent's base commit and unprotected.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_CHANGED_FILES, globToRegExp, protectedGlobs } from "./executor-publish.mjs";
import { readMessages } from "./executor-report.mjs";

/** Same caps as the build schema's `deletePaths` (BUILD_LIMITS.maxDeletes, .path). */
export const MAX_DELETE_PATHS = 20;
export const MAX_PATH = 300;
/** Where CODEOWNERS may live; read from the base commit, never the agent's checkout. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

// eslint-disable-next-line no-control-regex -- control characters are what it refuses
const CONTROL = /[\u0000-\u001f\u007f]/;

/** The agent's `deletePaths`: from a successful last result only; [] when absent. */
export function deletePathsFrom(messages) {
  if (!Array.isArray(messages)) return [];
  const result = messages.findLast((m) => m && typeof m === "object" && m.type === "result");
  if (!result || result.is_error === true) return [];
  const paths = result.structured_output?.deletePaths;
  return Array.isArray(paths) ? paths : [];
}

/**
 * Each listed path made repo-relative and checked; throws with the reason. No absolute path,
 * backslash, control character, empty, `.` or `..` segment, nor anything under `.git`.
 */
export function normalizePaths(paths) {
  if (!Array.isArray(paths)) throw new Error("deletePaths isn't a list");
  if (paths.length > MAX_DELETE_PATHS) {
    throw new Error(`${paths.length} deletePaths; the cap is ${MAX_DELETE_PATHS}`);
  }
  return paths.map((raw, i) => {
    if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_PATH) {
      throw new Error(`deletePaths[${i}] isn't a path of 1 to ${MAX_PATH} characters`);
    }
    if (CONTROL.test(raw) || raw.includes("\\") || raw.startsWith("/")) {
      throw new Error(`deletePaths[${i}] isn't a repo-relative path`);
    }
    const path = raw.replace(/\/+$/, "");
    const segments = path.split("/");
    if (segments.some((s) => s === "" || s === "." || s === "..")) {
      throw new Error(`deletePaths[${i}] has an empty, "." or ".." segment`);
    }
    if (segments[0] === ".git") throw new Error(`deletePaths[${i}] is inside .git`);
    return path;
  });
}

/**
 * Reasons the expanded deletions can't go ahead; empty when they can. `expanded` maps each
 * listed path to the files tracked under it at the base commit.
 */
export function checkDeletions(expanded, globs) {
  const reasons = [];
  const patterns = globs.map((g) => [g, globToRegExp(g)]);
  let total = 0;
  for (const [path, files] of expanded) {
    if (files.length === 0) reasons.push(`${path}: not tracked`);
    total += files.length;
    for (const file of files) {
      if (CONTROL.test(file)) {
        reasons.push(`${path}: holds a file name with control characters`);
        continue;
      }
      const hit = patterns.find(([, re]) => re.test(file));
      if (hit) reasons.push(`${file}: protected (${hit[0]})`);
    }
  }
  if (total > MAX_CHANGED_FILES) {
    reasons.push(`${total} files to delete; the cap is ${MAX_CHANGED_FILES}`);
  }
  return reasons;
}

/**
 * Deletes `files` (repo-relative) from the hostile checkout `root`. A file whose directory is not
 * where it should be (a symlinked directory on the way) is refused, so nothing outside the
 * checkout is touched; a file already gone is skipped. Returns the files deleted.
 */
export function deleteFiles({ root, files }) {
  const base = realpathSync(root);
  const deleted = [];
  for (const file of files) {
    const abs = join(base, file);
    let dir;
    try {
      dir = realpathSync(dirname(abs));
    } catch (err) {
      if (err.code === "ENOENT") continue;
      throw err;
    }
    if (dir !== resolve(base, dirname(file))) {
      throw new Error(`${file}: a symlinked directory is on its path`);
    }
    try {
      unlinkSync(abs);
      deleted.push(file);
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw new Error(`${file}: ${err.code ?? err.message}`, { cause: err });
      }
    }
  }
  return deleted;
}

function git(args, env) {
  return execFileSync(
    "git",
    ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    {
      env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      maxBuffer: 64 << 20,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
}

/** The files tracked at HEAD under each path (literal pathspecs: no globs or magic). */
function expand(paths, env) {
  return new Map(
    paths.map((path) => {
      const out = git(["ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD", "--", path], {
        ...env,
        GIT_LITERAL_PATHSPECS: "1",
      }).toString("utf8");
      return [path, out.split("\0").filter((f) => f !== "")];
    }),
  );
}

/** CODEOWNERS text at the base commit, or "". */
function baseCodeowners(env) {
  for (const path of CODEOWNERS_PATHS) {
    try {
      return git(["show", `HEAD:${path}`], env).toString("utf8");
    } catch {
      // not at this path
    }
  }
  return "";
}

export function run(env) {
  const out = (line) => appendFileSync(env.GITHUB_OUTPUT, `${line}\n`);
  const listed = deletePathsFrom(readMessages(env.EXECUTION_FILE));
  if (listed.length === 0) {
    out("deleted=0");
    return;
  }
  let files;
  try {
    const paths = normalizePaths(listed);
    const gitEnv = { PATH: env.PATH, GIT_DIR: env.GIT_DIR, GIT_WORK_TREE: env.WORKSPACE };
    const expanded = expand(paths, gitEnv);
    const profile = JSON.parse(readFileSync(env.PROFILE, "utf8"));
    const reasons = checkDeletions(expanded, protectedGlobs(profile, baseCodeowners(gitEnv)));
    if (reasons.length > 0) throw new Error(reasons.slice(0, 5).join("; "));
    files = [...new Set([...expanded.values()].flat())].sort();
  } catch (err) {
    const reason = `The agent's deletePaths were refused: ${err.message}`.slice(0, 900);
    out(`error=${reason.replace(/[\r\n]+/g, " ")}`);
    process.stdout.write(`${reason}\n`);
    return;
  }
  const deleted = deleteFiles({ root: env.WORKSPACE, files });
  for (const file of deleted) process.stdout.write(`Deleted (agent's deletePaths): ${file}\n`);
  out(`deleted=${deleted.length}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    run(process.env);
  } catch (err) {
    const reason = `Couldn't apply the agent's deletePaths: ${err.message}`.slice(0, 900);
    appendFileSync(process.env.GITHUB_OUTPUT, `error=${reason.replace(/[\r\n]+/g, " ")}\n`);
    process.stdout.write(`${reason}\n`);
  }
}
