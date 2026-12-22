#!/usr/bin/env node
// Go lint gate (AI-829): runs golangci-lint with the baseline's .golangci.yml (complexity, function
// size, duplicated blocks, layer imports, unused code) over the root module; the repo's `lint`
// script calls it. Only findings on lines changed since the base commit fail (`--new-from-rev`),
// so code that predates the preset passes. The base: a PR's merge commit (CI checks out depth 2)
// compares with its first parent; elsewhere the fork point from origin's default branch; on that
// branch itself, HEAD (only uncommitted work). No go.mod: a note, exit 0.
// golangci-lint: $GOLANGCI_LINT when set, else built once with `go install` at VERSION, by the
// repo's own Go toolchain (golangci-lint refuses code newer than the Go that built it); the Go
// checksum database verifies the download. Where Go is offline by design (GOPROXY=off, the agent
// sandbox) and the binary isn't there, it warns and skips: CI's `check` runs it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MODULE = "github.com/golangci/golangci-lint/v2/cmd/golangci-lint";
export const VERSION = "v2.5.0";

/**
 * The commit to compare with. `parents`: `git rev-list --parents -n 1 HEAD` output (HEAD then its
 * parents); `fork`: `git merge-base HEAD <origin default>` or null. Null when nothing was read.
 */
export function pickBase({ parents, fork }) {
  const shas = (parents ?? "").trim().split(/\s+/).filter(Boolean);
  if (shas.length === 3) return shas[1];
  const head = shas[0] ?? null;
  return fork && fork !== head ? fork : head;
}

/** The toolchain name from `go env GOVERSION` (`go1.24.1`), or null for a dev or odd build. */
export function toolchain(goVersion) {
  const name = (goVersion ?? "").trim().split(/\s+/)[0];
  return /^go\d+\.\d+(\.\d+)?$/.test(name) ? name : null;
}

/**
 * Where the binary lives and how to build it: under the runner's temp folder in CI, else the
 * user's cache folder; one folder per golangci-lint version and Go toolchain.
 */
export function installPlan({ env, home, goVersion }) {
  const root = env.RUNNER_TEMP || env.XDG_CACHE_HOME || path.join(home, ".cache");
  const dir = path.join(root, "golangci-lint", `${VERSION}-${goVersion ?? "local"}`);
  return {
    bin: path.join(dir, "golangci-lint"),
    args: ["install", `${MODULE}@${VERSION}`],
    env: { ...env, GOBIN: dir, GOFLAGS: "", ...(goVersion ? { GOTOOLCHAIN: goVersion } : {}) },
  };
}

/** The golangci-lint arguments: the whole root module, findings new since `base` only. */
export function lintArgs(base) {
  return ["run", `--new-from-rev=${base}`, "./..."];
}

const out = (r) => (r.status === 0 ? r.stdout.trim() : null);

function readBase(run) {
  const parents = out(run("git", ["rev-list", "--parents", "-n", "1", "HEAD"]));
  let fork = null;
  for (const ref of ["origin/HEAD", "origin/main"]) {
    fork = out(run("git", ["merge-base", "HEAD", ref]));
    if (fork) break;
  }
  return pickBase({ parents, fork });
}

/** The golangci-lint binary to run; `{ skip }` when it can't be had offline, `{ error }` else. */
function linter({ env, home, run, exists }) {
  if (env.GOLANGCI_LINT) return { bin: env.GOLANGCI_LINT };
  const offline = `Go is offline here (GOPROXY=off), so golangci-lint ${VERSION} can't be built`;
  const goVersion = out(run("go", ["env", "GOVERSION"]));
  // Offline, `go env` itself fails when go.mod asks for a toolchain this machine lacks.
  if (goVersion === null) {
    return env.GOPROXY === "off"
      ? { skip: offline }
      : { error: "go is not installed or fails in this repo" };
  }
  const plan = installPlan({ env, home, goVersion: toolchain(goVersion) });
  if (exists(plan.bin)) return { bin: plan.bin };
  if (out(run("go", ["env", "GOPROXY"])) === "off") return { skip: offline };
  const built = run("go", plan.args, { env: plan.env, stdio: "inherit" });
  if (built.status !== 0) return { error: `go install ${MODULE}@${VERSION} failed` };
  return { bin: plan.bin };
}

/** Runs the gate; returns the exit code. Dependencies are passed in for tests. */
export function main({ root, env, home, run, exists, log }) {
  if (!exists(path.join(root, "go.mod"))) {
    log("go-lint: no go.mod; skipped");
    return 0;
  }
  const base = readBase(run);
  if (!base) {
    log("go-lint: can't read the base commit (no git history); fetch it, then run again");
    return 1;
  }
  const found = linter({ env, home, run, exists });
  if (found.skip) {
    log(`go-lint: ${found.skip}; skipped here, CI's check runs it`);
    return 0;
  }
  if (found.error) {
    log(`go-lint: ${found.error}`);
    return 1;
  }
  return run(found.bin, lintArgs(base), { stdio: "inherit" }).status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const run = (cmd, args, opts = {}) =>
    spawnSync(cmd, args, { cwd: root, encoding: "utf8", env: process.env, ...opts });
  process.exitCode = main({
    root,
    env: process.env,
    home: os.homedir(),
    run,
    exists: existsSync,
    log: (msg) => process.stdout.write(`${msg}\n`),
  });
}
