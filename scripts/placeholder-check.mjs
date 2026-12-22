// Placeholder check (AI-997): a PR fails when a line it adds still holds a known placeholder, such
// as an image pinned to `@sha256:` + `REPLACE_WITH_DIGEST`. Only lines the PR adds count: a
// placeholder already on the base passes until someone edits its line. Docs (`docs/` folders,
// markdown) and test files and fixtures are exempt; they quote placeholders on purpose.
//
// Runs inside `scripts/context-budget.mjs` (the lint step of `platform/actions/ci-check`, here and
// in managed repos), with the same base, next to the ratchet. No base: skipped. Each problem
// names the file and line, so the fix task reads them from the failed check's log like any other.
// No dependencies: managed repos run it from the pinned action.
import { execFileSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanGitEnv } from "./git-env.mjs";

/**
 * The known placeholders. Case-sensitive except the digest one, so `replaceWith(` or `changeMe`
 * in code never matches.
 */
export const PATTERNS = [
  { name: "REPLACE_WITH_", re: /\bREPLACE_WITH_\w*/ },
  { name: "REPLACE_ME", re: /\bREPLACE_ME\b/ },
  { name: "CHANGE_ME", re: /\bCHANGE_?ME\b/ },
  { name: "TODO-digest", re: /\bTODO[-_]?digest\b/i },
  { name: "all-zero digest", re: /\bsha256:0{64}\b/ },
];

/** This file names every pattern; it would flag itself. */
const SELF = "scripts/placeholder-check.mjs";
const DOC_EXT = /\.(md|mdx|markdown|rst)$/i;
const DOC_DIRS = new Set(["docs", "doc"]);
const TEST_DIRS = new Set([
  "test",
  "tests",
  "__tests__",
  "fixtures",
  "__fixtures__",
  "testdata",
  "__snapshots__",
]);
const TEST_FILE = /(\.(test|spec)\.[^/]+|_test\.go|_test\.py)$|(^|\/)test_[^/]*\.py$/;
/** Untracked files larger than this are skipped (generated output, not hand-written). */
const MAX_UNTRACKED_BYTES = 1_000_000;

/** True for a docs file or a test file or fixture: never flagged. */
export function isExempt(path) {
  if (path === SELF || DOC_EXT.test(path) || TEST_FILE.test(path)) return true;
  const dirs = path.split("/").slice(0, -1);
  return dirs.some((d) => DOC_DIRS.has(d) || TEST_DIRS.has(d));
}

/** `"a b"` as git quotes an unusual path, unquoted (octal escapes stay as they are). */
const unquote = (p) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p);

/**
 * The lines a `git diff -U0 --src-prefix=a/ --dst-prefix=b/` adds: `{ path, line, text }`, with
 * `line` the 1-based line number in the new file. Deleted files add nothing.
 */
export function addedLines(diff) {
  const out = [];
  let path = null;
  let line = 0;
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      path = null;
      inHunk = false;
    } else if (!inHunk && raw.startsWith("+++ ")) {
      const target = unquote(raw.slice(4));
      path = target.startsWith("b/") ? target.slice(2) : null;
    } else if (raw.startsWith("@@")) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      inHunk = Boolean(m);
      line = m ? Number(m[1]) : 0;
    } else if (inHunk && path && raw.startsWith("+")) {
      out.push({ path, line, text: raw.slice(1) });
      line++;
    } else if (inHunk && raw.startsWith(" ")) {
      line++;
    }
  }
  return out;
}

/** Every line of an untracked file counts as added: `{ path, line, text }`. */
export function untrackedLines(path, text) {
  return text.split("\n").map((t, i) => ({ path, line: i + 1, text: t }));
}

/** `{ path, line, pattern, match }` for each added line outside docs and tests with a placeholder. */
export function placeholderProblems(lines) {
  const problems = [];
  for (const { path, line, text } of lines) {
    if (isExempt(path)) continue;
    for (const { name, re } of PATTERNS) {
      const m = re.exec(text);
      if (m) problems.push({ path, line, pattern: name, match: m[0].slice(0, 80) });
    }
  }
  return problems;
}

/** A value for a GitHub workflow command property (file=, line=): no `:`, `,` or line breaks. */
const escapeProperty = (s) =>
  s
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A")
    .replace(/:/g, "%3A")
    .replace(/,/g, "%2C");
/** A workflow command message: no line breaks. */
const escapeMessage = (s) => s.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");

/**
 * The lines to print and whether the check fails. `annotate` (on GitHub Actions) prints each
 * problem as an `::error` with its file and line; the message names them too, for the log.
 */
export function placeholderReport(problems, { annotate = false } = {}) {
  if (problems.length === 0) return { lines: ["placeholders: ok"], failed: false };
  const lines = problems.map((p) => {
    const msg = `Unresolved placeholder at ${p.path}:${p.line}: "${p.match}" (${p.pattern})`;
    return annotate
      ? `::error file=${escapeProperty(p.path)},line=${p.line}::${escapeMessage(msg)}`
      : `FAIL ${escapeMessage(msg)}`;
  });
  return {
    lines: [
      ...lines,
      "",
      "Replace each placeholder with the real value before the PR merges (AI-997). An image digest: look it up from the registry and pin it.",
    ],
    failed: true,
  };
}

/**
 * The added lines of the working tree against `ref` (a resolved commit): `git diff` for tracked
 * files, plus every line of untracked, not-ignored files (a build's new files before commit).
 */
export function addedSince(dir, ref) {
  const git = (args) =>
    execFileSync("git", ["-c", "core.quotePath=false", ...args], {
      cwd: dir,
      env: cleanGitEnv(),
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  const diff = git([
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "-U0",
    "-M",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    ref,
  ]);
  const lines = addedLines(diff);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"])
    .split("\0")
    .filter(Boolean);
  for (const path of untracked) {
    if (isExempt(path)) continue;
    const full = join(dir, path);
    try {
      // One open file handle for the size check and the read, so the file can't change between them.
      const fd = openSync(full, "r");
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > MAX_UNTRACKED_BYTES) continue;
        const text = readFileSync(fd, "utf8");
        if (!text.includes("\0")) lines.push(...untrackedLines(path, text));
      } finally {
        closeSync(fd);
      }
    } catch {
      // Gone or unreadable since the listing: nothing to check.
    }
  }
  return lines;
}
