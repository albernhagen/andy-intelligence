#!/usr/bin/env node
// Changed-file checks (AI-983): what a build, fix or sync agent task runs as its checks when its
// project uses the default pnpm checks (AI-670). It reads the task's changed files from git and
// runs lint (the root's `lint:changed` on those files when it has one), then typecheck, tests and build for the packages those files touch and the packages
// that depend on them, in two parallel lanes. Docs-only changes run lint and the tests that read docs. Anything it can't
// place (no git, no base commit, a root or install file changed) runs the full default checks,
// never nothing. PR CI still runs the full suite.
//
// The executor copies this file alone to $TMPDIR before the agent starts and again before its
// own check pass, so it imports only node: modules and the checkout can't swap it.
//
// CLI: `node changed-checks.mjs [--since-last-pass] [--base <ref>] [--dry-run]`, from the
// repo's root. `--since-last-pass` checks only what changed since this script last passed here
// (the self-review re-run); `--dry-run` prints the plan as JSON and runs nothing.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The checks a default project ran before AI-983, in order; the full suite. */
export const FULL = ["lint", "typecheck", "test", "build"];

const DOC = /\.(md|mdx|txt|png|jpe?g|gif|webp|ico)$/i;
const CODE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|svg)$/i;
// Install inputs at any depth: a change here can change what every package resolves.
const INSTALL = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]);

/**
 * A changed file's kind: `doc` (no check reads it but lint), `code` (the test graph follows it),
 * `other` (tests may read it from disk: all tests run), or `global` (a root or install file: the
 * full suite runs). `deleted` code is `other`: a test that imported it can't be traced.
 */
export function kindOf(file, status = "M") {
  const base = file.split("/").pop();
  if (INSTALL.has(base)) return "global";
  if (DOC.test(file)) return "doc";
  if (!file.includes("/")) return "global";
  if (CODE.test(file)) return status === "D" ? "other" : "code";
  return "other";
}

/** The `packages:` globs in a pnpm-workspace.yaml (`- apps/*` lines); `!` exclusions dropped. */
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

/** The package that owns `file`: the longest package directory it sits in, else null. */
export function ownerOf(file, packages) {
  let best = null;
  for (const pkg of packages) {
    if (file.startsWith(`${pkg.dir}/`) && (!best || pkg.dir.length > best.dir.length)) best = pkg;
  }
  return best;
}

/** True when a root script hands the work to each package (`pnpm -r` / `--recursive`). */
export const recursive = (script) => /\bpnpm\b[^&|;]*\s(-r|--recursive)\b/.test(script ?? "");
/** True when the root test script ends in `vitest run`, so `vitest related` can stand in. */
export const vitestRoot = (script) => /(^|&&\s*)vitest run\s*$/.test((script ?? "").trim());

const run = (name) => ({
  label: `pnpm run --if-present ${name}`,
  argv: ["pnpm", "run", "--if-present", name],
});

function filtered(name, names) {
  const filters = [...names].sort().flatMap((n) => ["--filter", `...${n}`]);
  return {
    label: `pnpm ${filters.join(" ")} run --if-present ${name}`,
    argv: ["pnpm", ...filters, "run", "--if-present", name],
  };
}

/** The full suite: lint first, then typecheck and build beside the tests. */
export function fullPlan(reason) {
  return {
    mode: "full",
    reason,
    lint: run("lint"),
    lanes: [[run("typecheck"), run("build")], [run("test")]],
  };
}

/** Typecheck or build: the root's own when it doesn't recurse, else only the touched packages. */
function packageStep(name, scripts, names) {
  if (!scripts[name]) return [];
  if (!recursive(scripts[name])) return [run(name)];
  return names.size > 0 ? [filtered(name, names)] : [];
}

/** The root's `lint:changed` over the changed files that still exist, else its full `lint`. */
function lintStep(scripts, kinds) {
  if (!scripts["lint:changed"]) return scripts.lint ? run("lint") : null;
  const files = kinds.filter((c) => c.status !== "D").map((c) => `./${c.file}`);
  const argv = ["pnpm", "run", "lint:changed", ...files];
  return { label: `pnpm run lint:changed (${files.length} files)`, argv };
}

function testStep(scripts, names, codeFiles, allTests) {
  if (!scripts.test) return [];
  if (allTests) return [run("test")];
  if (vitestRoot(scripts.test)) {
    // `vitest related` runs a test file it is given, and the tests importing a source file.
    if (codeFiles.length === 0) return [];
    const argv = ["pnpm", "exec", "vitest", "related", "--run", "--passWithNoTests", ...codeFiles];
    return [
      {
        label: `pnpm exec vitest related --run --passWithNoTests (${codeFiles.length} files)`,
        argv,
      },
    ];
  }
  if (recursive(scripts.test)) return names.size > 0 ? [filtered("test", names)] : [];
  return [run("test")];
}

/**
 * The checks for `changes` (`{file, status}`), given the root's `scripts` and the workspace's
 * `packages` (`{dir, name}`). Null changes (git couldn't say) or a global file: the full suite.
 * A changed doc adds `docTests`, the test files that read docs from disk.
 */
export function plan(changes, scripts, packages, docTests = []) {
  if (changes === null) return fullPlan("no base commit to compare with");
  if (changes.length === 0) return fullPlan("no changed files found");
  const kinds = changes.map((c) => ({ ...c, kind: kindOf(c.file, c.status) }));
  const global = kinds.find((c) => c.kind === "global");
  if (global) return fullPlan(`${global.file} changed`);
  const names = new Set();
  for (const c of kinds) {
    const owner = c.kind === "doc" ? null : ownerOf(c.file, packages);
    if (owner) names.add(owner.name);
  }
  // `./`: a file named like an option stays a file.
  const codeFiles = kinds.filter((c) => c.kind === "code").map((c) => `./${c.file}`);
  const anyDoc = kinds.some((c) => c.kind === "doc");
  if (anyDoc && vitestRoot(scripts.test)) codeFiles.push(...docTests.map((t) => `./${t}`));
  const allTests =
    kinds.some((c) => c.kind === "other") ||
    (anyDoc && docTests.length > 0 && !vitestRoot(scripts.test));
  const docsOnly = kinds.every((c) => c.kind === "doc");
  const lint = lintStep(scripts, kinds);
  const lanes = [
    [...packageStep("typecheck", scripts, names), ...packageStep("build", scripts, names)],
    testStep(scripts, names, codeFiles, allTests),
  ].filter((lane) => lane.length > 0);
  const reason = docsOnly
    ? "docs only"
    : `${changes.length} changed files in ${names.size} packages`;
  return { mode: "selected", reason, lint, lanes, packages: [...names].sort() };
}

// ---- git and the workspace ------------------------------------------------------------------

function git(root, args) {
  const res = spawnSync(
    "git",
    ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  return res.status === 0 ? res.stdout : null;
}

/** The commit to compare with: `--base`, a merge in progress, else the remote default branch. */
export function findBase(root, explicit) {
  const refs = explicit
    ? [explicit]
    : ["MERGE_HEAD", "origin/HEAD", "origin/main", "origin/master"];
  for (const ref of refs) {
    if (git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) === null) continue;
    const base = git(root, ["merge-base", "HEAD", ref]);
    if (base) return base.trim();
    if (explicit) return null;
  }
  return null;
}

/** NUL-separated `git diff --name-status -z` output as `{status, file}`. */
export function parseNameStatus(text) {
  const parts = text.split("\0").filter((p) => p !== "");
  const out = [];
  for (let i = 0; i + 1 < parts.length; i += 2)
    out.push({ status: parts[i][0], file: parts[i + 1] });
  return out;
}

/** True when `git ls-files -v` marks a file skip-worktree or assume-unchanged: diff would hide it. */
export const hidesChanges = (lsFilesV) => /^(S|[a-z]) /m.test(lsFilesV);

/**
 * True when an untracked entry is a placeholder Claude Code's sandbox binds at a protected path
 * the repo lacks (`.bash_profile`, `.vscode`, ...; AI-1355): `stat` (its lstat, or null) shows a
 * device rather than a file or symlink, or an empty file the task can't read. Not a change.
 */
export function sandboxPlaceholder(stat, readable) {
  if (!stat) return false;
  if (!stat.isFile()) return !stat.isSymbolicLink();
  return stat.size === 0 && !readable;
}

function isPlaceholder(root, file) {
  const full = path.join(root, file);
  let stat;
  try {
    stat = lstatSync(full);
  } catch {
    return false;
  }
  let readable = true;
  if (stat.isFile() && stat.size === 0) {
    try {
      accessSync(full, constants.R_OK);
    } catch {
      readable = false;
    }
  }
  return sandboxPlaceholder(stat, readable);
}

/**
 * Files changed between `base` and the working tree, untracked ones included (sandbox
 * placeholders left out); null if git fails or the index hides a file from diff.
 */
export function changedFiles(root, base) {
  const flags = git(root, ["ls-files", "-v"]);
  if (flags === null || hidesChanges(flags)) return null;
  const diff = git(root, ["diff", "--name-status", "--no-renames", "-z", base, "--"]);
  const untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (diff === null || untracked === null) return null;
  const changes = parseNameStatus(diff);
  const seen = new Set(changes.map((c) => c.file));
  for (const file of untracked.split("\0")) {
    if (file !== "" && !seen.has(file) && !isPlaceholder(root, file))
      changes.push({ status: "A", file });
  }
  return changes;
}

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function subdirs(root, dir) {
  try {
    return readdirSync(path.join(root, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => `${dir}/${e.name}`);
  } catch {
    return [];
  }
}

/** The workspace's packages (`{dir, name}`) from `dir` and `dir/*` globs; others are skipped. */
export function readPackages(root) {
  let yaml;
  try {
    yaml = readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8");
  } catch {
    return [];
  }
  const dirs = workspaceGlobs(yaml).flatMap((g) => {
    const clean = g.replace(/\/+$/, "");
    if (clean.endsWith("/*")) return subdirs(root, clean.slice(0, -2));
    return clean.includes("*") ? [] : [clean];
  });
  return dirs
    .map((dir) => ({ dir, name: readJson(path.join(root, dir, "package.json"))?.name }))
    .filter((p) => typeof p.name === "string");
}

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const READS_DISK = /\b(readFileSync|readFile|readdirSync|readdir)\b/;
const NAMES_DOCS = /\.md\b|\bdocs\/|\bprocedures\b/;

/** Test files that read files from disk and name docs: a doc change can break them. */
export function docTestsIn(root) {
  const listed = git(root, ["ls-files", "-z"]);
  if (listed === null) return [];
  return listed
    .split("\0")
    .filter((f) => TEST_FILE.test(f))
    .filter((f) => {
      let text;
      try {
        text = readFileSync(path.join(root, f), "utf8");
      } catch {
        return false;
      }
      return READS_DISK.test(text) && NAMES_DOCS.test(text);
    });
}

// ---- the last pass (`--since-last-pass`) -----------------------------------------------------

/**
 * Where a pass is recorded: per checkout, in the task's own `$TMPDIR` (the sandbox's writable
 * temp folder); none without one, and then `--since-last-pass` checks everything changed.
 */
export function recordPath(root, dir = process.env.TMPDIR) {
  if (!dir) return null;
  const key = createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16);
  return path.join(dir, `changed-checks-${key}.json`);
}

function hashOf(root, file) {
  try {
    return createHash("sha1")
      .update(readFileSync(path.join(root, file)))
      .digest("hex");
  } catch {
    return "missing";
  }
}

/** Each changed file's content hash, the state a pass is recorded against. */
export function snapshot(root, changes) {
  return Object.fromEntries(changes.map((c) => [c.file, hashOf(root, c.file)]));
}

/**
 * The changes since a recorded pass: files whose content differs from it, and files it held that
 * are no longer changed (reverted to the base). Null when there is no usable record.
 */
export function sinceLastPass(record, base, changes, current) {
  if (!record || record.base !== base || typeof record.files !== "object") return null;
  const out = changes.filter((c) => record.files[c.file] !== current[c.file]);
  for (const file of Object.keys(record.files)) {
    if (!(file in current)) out.push({ status: "M", file });
  }
  return out;
}

// ---- running ---------------------------------------------------------------------------------

function exec(step, root) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(step.argv[0], step.argv.slice(1), { cwd: root, env: process.env });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (e) => resolve({ step, code: 1, output: String(e), seconds: 0 }));
    child.on("close", (code) => {
      resolve({
        step,
        code: code ?? 1,
        output,
        seconds: Math.round((Date.now() - started) / 1000),
      });
    });
  });
}

/** ANSI colour codes, which tools add to their output. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * AI-1418: a path the output names that is in the checkout but can't be read: a file the sandbox
 * blocks (its unreadable placeholder, AI-1405), whatever words the tool used. Only lines that also
 * report a permission error count, so a real failure that merely mentions such a file stays the
 * PR's. Each word of those lines (quotes, brackets and trailing punctuation dropped) is tried as a
 * path; at most BLOCKED_READ_TRIES distinct words. `open` is injectable for tests.
 */
export function blockedRead(output, root, open = openWithoutWaiting) {
  const words = new Set(
    String(output ?? "")
      .replace(ANSI, "")
      .split("\n")
      .filter((line) => PERMISSION_ERROR.test(line))
      .flatMap((line) => line.split(/[\s"'`()[\]<>]+/))
      .map((w) => w.replace(/[:,;.]+$/, ""))
      .filter((w) => w.length > 0 && w.length <= 300),
  );
  const base = path.resolve(root);
  let tries = 0;
  for (const word of words) {
    if (++tries > BLOCKED_READ_TRIES) break;
    const abs = path.resolve(base, word);
    if (abs === base || !abs.startsWith(`${base}${path.sep}`)) continue;
    try {
      open(abs);
    } catch (error) {
      if (error?.code === "EACCES" || error?.code === "EPERM") return path.relative(base, abs);
    }
  }
  return null;
}

/** A line reporting that a read was refused, in the words Node, Go, Python and shells use. */
const PERMISSION_ERROR = /\b(?:EACCES|EPERM)\b|permission denied|operation not permitted/i;

/**
 * Opens and closes a path without waiting: O_NONBLOCK makes opening a named pipe with no writer
 * return at once (a socket fails with ENXIO), so no check-then-open race is needed.
 */
function openWithoutWaiting(p) {
  closeSync(openSync(p, constants.O_RDONLY | constants.O_NONBLOCK));
}

/** Words of a failed step's output tried as paths (ADR-0191: a cap on reads). */
export const BLOCKED_READ_TRIES = 5000;

// ---- failed test files (kept alike in executor-failed-files.mjs and changed-checks.mjs) ----
/** The line of changed-checks' summary that names the failing test files (AI-1529). */
export const FAILED_FILES_LINE = "=== failed test files: ";
/** Failing test files named at most, for the same line. */
const FAILED_FILES_MAX = 20;
/** A line a test runner marks as failed, after pnpm's `<package> <script>: ` prefix if any. */
const FAILED_LINE = /^(?:\S+ \S+: )?\s*(?:FAIL|FAILED|❯|×|✗|✘|✖)\s/;
/** A failed Go test's own line (`    plan_test.go:12: ...`) and a failed Terraform test file's. */
const FAILED_PLACE = /^\s*(\S+_test\.go):\d+:|^\s*(\S+\.tftest\.hcl)\.\.\. fail/;
const TEST_PATH =
  /(?:^|[\s(|])((?:[\w@.+-]*\/)*(?:[\w@+.-]+\.(?:test|spec)\.[cm]?[jt]sx?|[\w.-]+_test\.(?:go|py)|[\w.-]+\.tftest\.hcl|test_[\w.-]+\.py))(?=$|[\s:,)>])/g;

/**
 * AI-1529: the test files a check's output marks as failed, each once. The middle of a long output
 * is cut before the control plane reads it, so the summary names them (`FAILED_FILES_LINE`).
 */
export function failedTestFiles(output) {
  const found = new Set();
  for (const line of String(output ?? "")
    .replace(ANSI, "")
    .split("\n")) {
    const place = FAILED_PLACE.exec(line);
    if (place) found.add(place[1] ?? place[2]);
    else if (FAILED_LINE.test(line)) for (const m of line.matchAll(TEST_PATH)) found.add(m[1]);
  }
  return [...found].map((f) => f.replace(/^\.\//, "")).slice(0, FAILED_FILES_MAX);
}

// ---- end of failed test files ----

function report(result) {
  const verdict = result.code === 0 ? "PASS" : "FAIL";
  process.stdout.write(
    `\n=== ${verdict} ${result.step.label} (${result.seconds}s)\n${result.output}`,
  );
}

/** Lint first, then each lane's steps in order, the lanes side by side. A lane stops at a failure. */
export async function execute(p, root) {
  const results = [];
  if (p.lint) {
    results.push(await exec(p.lint, root));
    report(results[0]);
  }
  const lanes = p.lanes.map(async (lane) => {
    for (const step of lane) {
      const r = await exec(step, root);
      results.push(r);
      report(r);
      if (r.code !== 0) return;
    }
  });
  await Promise.all(lanes);
  return results;
}

function options(argv) {
  const at = argv.indexOf("--base");
  return {
    since: argv.includes("--since-last-pass"),
    dryRun: argv.includes("--dry-run"),
    base: at >= 0 ? argv[at + 1] : undefined,
  };
}

/** The plan for this checkout, and what to record when it passes. */
export function planFor(root, opts) {
  const scripts = readJson(path.join(root, "package.json"))?.scripts ?? {};
  const base = findBase(root, opts.base);
  const changes = base ? changedFiles(root, base) : null;
  if (!changes) return { plan: plan(null, scripts, []), record: null };
  const current = snapshot(root, changes);
  const file = recordPath(root);
  const since = opts.since && file ? sinceLastPass(readJson(file), base, changes, current) : null;
  const record = file ? { file, data: { base, files: current } } : null;
  if (since?.length === 0) {
    return {
      plan: { mode: "none", reason: "nothing changed since the last pass", lint: null, lanes: [] },
      record,
    };
  }
  const subset = since ?? changes;
  const docTests = subset.some((c) => kindOf(c.file, c.status) === "doc") ? docTestsIn(root) : [];
  const p = plan(subset, scripts, readPackages(root), docTests);
  if (since) p.reason = `since the last pass: ${p.reason}`;
  return { plan: p, record };
}

export async function main(root, argv) {
  const opts = options(argv);
  const { plan: p, record } = planFor(root, opts);
  if (opts.dryRun) {
    process.stdout.write(`${JSON.stringify(p, null, 2)}\n`);
    return 0;
  }
  process.stdout.write(`changed-checks: ${p.mode} (${p.reason})\n`);
  const results = await execute(p, root);
  const failed = results.filter((r) => r.code !== 0);
  process.stdout.write(`\n=== changed-checks: ${results.length} run, ${failed.length} failed\n`);
  for (const r of results)
    process.stdout.write(`${r.code === 0 ? "PASS" : "FAIL"} ${r.step.label}\n`);
  const files = failedTestFiles(failed.map((r) => r.output).join("\n"));
  if (files.length > 0) process.stdout.write(`${FAILED_FILES_LINE}${files.join(", ")}\n`);
  // AI-1418: last, so the executor sees it even when the middle of the output is cut.
  for (const r of failed) {
    const blocked = blockedRead(r.output, root);
    if (blocked) process.stdout.write(`=== sandbox blocked: ${r.step.label} (${blocked})\n`);
  }
  if (failed.length > 0) return 1;
  if (record) writeFileSync(record.file, JSON.stringify(record.data));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.cwd(), process.argv.slice(2));
}
