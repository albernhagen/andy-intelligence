#!/usr/bin/env node
// Lint in one ESLint process per workspace package, then one for everything else (AI-609).
// Type-aware rules (eslint.preset.js) keep a TypeScript program per tsconfig alive for the whole
// run, so one `eslint .` over the monorepo grew past Node's 4 GB heap on the CI runner. Each
// package alone peaks near 2.5 GB, and the runs take the same total time. Runs one after another
// (CI runs typecheck, test and build beside lint). Extra arguments (`--fix`,
// `--prune-suppressions`) go to every run. A repo without pnpm-workspace.yaml gets one `eslint .`.
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The `packages:` globs in a pnpm-workspace.yaml: `- apps/*` lines; `!` exclusions dropped. */
export function workspaceGlobs(yaml) {
  const globs = [];
  let inPackages = false;
  for (const raw of yaml.split("\n")) {
    const line = raw.replace(/#.*$/, "").trimEnd();
    if (line === "") continue;
    if (!/^\s/.test(line)) {
      inPackages = line === "packages:";
      continue;
    }
    const item = /^\s+-\s+["']?([^"']+?)["']?$/.exec(line);
    if (inPackages && item && !item[1].startsWith("!")) globs.push(item[1]);
  }
  return globs;
}

/** Package directories for globs of the form `dir`, `dir/*`; `listDirs(dir)` names its subdirs. */
export function packageDirs(globs, listDirs) {
  const dirs = new Set();
  for (const glob of globs) {
    const clean = glob.replace(/\/+$/, "");
    if (clean.endsWith("/*")) {
      const parent = clean.slice(0, -2);
      for (const name of listDirs(parent)) dirs.add(`${parent}/${name}`);
    } else if (!clean.includes("*")) {
      dirs.add(clean);
    } else {
      throw new Error(`eslint-split: unsupported workspace glob '${glob}' (use dir or dir/*)`);
    }
  }
  return [...dirs].sort();
}

/** The ESLint argument lists to run, in order: one per package, then the rest of the repo. */
// A package with nothing to lint (docs only, every file ignored) passes, as under `eslint .`.
export function plan(dirs, extra = []) {
  if (dirs.length === 0) return [[".", ...extra]];
  const quiet = ["--no-error-on-unmatched-pattern", ...extra];
  const rest = [".", ...dirs.flatMap((d) => ["--ignore-pattern", `${d}/**`])];
  return [...dirs.map((d) => [d, ...quiet]), [...rest, ...quiet]];
}

function listDirs(root, dir) {
  try {
    return readdirSync(path.join(root, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

function readWorkspace(root) {
  try {
    return readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
}

/** Runs each planned ESLint, returns the exit code: 0 only when every run passed. */
export function main(root, extra, run = spawnSync) {
  const dirs = packageDirs(workspaceGlobs(readWorkspace(root)), (d) => listDirs(root, d));
  let failed = 0;
  for (const args of plan(dirs, extra)) {
    process.stdout.write(`eslint ${args[0]}\n`);
    const result = run("eslint", args, { cwd: root, stdio: "inherit" });
    if (result.status !== 0) failed = result.status ?? 1;
  }
  return failed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.cwd(), process.argv.slice(2));
}
