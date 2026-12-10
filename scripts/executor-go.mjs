#!/usr/bin/env node
// Go modules for the build sandbox (AI-655, ADR-0235), the Go side of ADR-0072. The sandbox has
// no route to the Go module proxy, so the agent job downloads every tracked go.mod's modules
// before the agent, outside the sandbox, into a module cache the sandbox reads but can't write.
// Inside, the Claude Code step sets GOPROXY=off, so `go build` and `go test` read that cache.
// `go mod download` fetches module files only: no module or project code runs. GOTOOLCHAIN=local
// keeps go from fetching and running another toolchain.
//
// Usage: executor-go.mjs dirs | download
//   dirs: env GIT_DIR (the pre-agent copy of .git), GITHUB_OUTPUT. Writes `found` (true|false)
//     and `dirs` (JSON array of repo-relative module directories, "." for the root).
//   download: env DIRS (that JSON), WORKSPACE, GOMODCACHE. Runs `go mod download all` in each,
//     then restores its go.mod and go.sum, so the checkout is as it was. A failure only warns.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** At most this many modules are downloaded; the rest are skipped and logged. */
export const MAX_MODULES = 20;
const SAFE_DIR = /^(\.|[A-Za-z0-9_][A-Za-z0-9._-]*(\/[A-Za-z0-9_][A-Za-z0-9._-]*)*)$/;
/** Directories go itself ignores, plus vendored JS. */
const SKIPPED = new Set(["vendor", "testdata", "node_modules"]);

/** The module directories among tracked paths: each go.mod's directory, safe names only. */
export function moduleDirs(paths) {
  const dirs = paths
    .filter((p) => p === "go.mod" || p.endsWith("/go.mod"))
    .map((p) => (p === "go.mod" ? "." : p.slice(0, -"/go.mod".length)))
    .filter((d) => SAFE_DIR.test(d) && !d.split("/").some((s) => SKIPPED.has(s)));
  return [...new Set(dirs)].sort();
}

/** The environment `go mod download` runs with: the public proxy and checksum database only. */
export function downloadEnv(env) {
  return {
    PATH: env.PATH,
    HOME: env.HOME,
    GOMODCACHE: env.GOMODCACHE,
    GOPROXY: "https://proxy.golang.org",
    GOSUMDB: "sum.golang.org",
    GONOSUMDB: "",
    GONOPROXY: "",
    GOPRIVATE: "",
    GOINSECURE: "",
    GOTOOLCHAIN: "local",
    GOWORK: "off",
    GOFLAGS: "-mod=mod",
    GOENV: "off",
    GOTELEMETRY: "off",
  };
}

/** The files `go mod download` may rewrite (missing go.sum hashes); restored after it. */
export const MODULE_FILES = ["go.mod", "go.sum"];

/**
 * Runs `fn` in module directory `dir`, then puts go.mod and go.sum back as they were (removing
 * one that didn't exist), so the platform's download never shows up as the agent's change.
 */
export function withModuleFilesRestored(dir, fn) {
  const before = MODULE_FILES.map((name) => {
    try {
      return [name, readFileSync(join(dir, name))];
    } catch (err) {
      if (err.code === "ENOENT") return [name, null];
      throw err;
    }
  });
  try {
    return fn();
  } finally {
    for (const [name, data] of before) {
      if (data === null) rmSync(join(dir, name), { force: true });
      else writeFileSync(join(dir, name), data);
    }
  }
}

/**
 * Why module directory `dir` mustn't be downloaded in; null when it may. A symlinked directory or
 * go.mod/go.sum (a PR head an earlier agent wrote can track one) would let go, and the restore,
 * write outside the checkout.
 */
export function moduleDirProblem(workspace, dir) {
  try {
    const base = realpathSync(workspace);
    if (realpathSync(join(base, dir)) !== resolve(base, dir)) return "a symlinked directory";
    for (const name of MODULE_FILES) {
      try {
        if (lstatSync(join(base, dir, name)).isSymbolicLink()) return `${name} is a symlink`;
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
    }
    return null;
  } catch (err) {
    return `unreadable (${err.code ?? "error"})`;
  }
}

function dirsCommand(env) {
  const listed = execFileSync(
    "git",
    ["-c", "core.fsmonitor=false", "ls-tree", "-r", "-z", "--name-only", "--full-tree", "HEAD"],
    {
      env: {
        PATH: env.PATH,
        GIT_DIR: env.GIT_DIR,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      maxBuffer: 256 << 20,
    },
  )
    .toString("utf8")
    .split("\0");
  const all = moduleDirs(listed);
  const dirs = all.slice(0, MAX_MODULES);
  if (all.length > dirs.length) {
    process.stdout.write(`${all.length} Go modules; downloading the first ${MAX_MODULES}.\n`);
  }
  appendFileSync(env.GITHUB_OUTPUT, `found=${dirs.length > 0}\ndirs=${JSON.stringify(dirs)}\n`);
  process.stdout.write(`Go modules: ${dirs.length === 0 ? "none" : dirs.join(", ")}\n`);
}

function downloadCommand(env) {
  const dirs = JSON.parse(env.DIRS ?? "[]");
  if (!Array.isArray(dirs) || !dirs.every((d) => typeof d === "string" && SAFE_DIR.test(d))) {
    throw new Error("DIRS isn't a list of module directories");
  }
  for (const dir of dirs) {
    process.stdout.write(`go mod download all (${dir})\n`);
    const cwd = join(env.WORKSPACE, dir);
    const problem = moduleDirProblem(env.WORKSPACE, dir);
    if (problem) {
      process.stdout.write(
        `::warning title=claude-executor::Skipped the Go modules of ${dir}: ${problem}.\n`,
      );
      continue;
    }
    try {
      withModuleFilesRestored(cwd, () =>
        execFileSync("go", ["mod", "download", "all"], {
          cwd,
          env: downloadEnv(env),
          stdio: "inherit",
        }),
      );
    } catch {
      // The agent still runs: its Go checks then fail and it reports why, as any build would.
      process.stdout.write(
        `::warning title=claude-executor::Couldn't download the Go modules of ${dir}; Go builds there may fail.\n`,
      );
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  if (command === "dirs") dirsCommand(process.env);
  else if (command === "download") downloadCommand(process.env);
  else {
    process.stderr.write("usage: executor-go.mjs dirs | download\n");
    process.exit(2);
  }
}
