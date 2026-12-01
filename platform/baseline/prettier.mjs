// Keeps the starter's `prettier --check .` off code the repo already had (AI-424). Onboarding a
// repo with, say, a Go backend and golden JSON fixtures left `check-lint` red on main. After the
// baseline files are written, `fitPrettier` runs Prettier in the clone and, for each failing file
// that was tracked before the baseline:
//   - under a subdirectory: ignores the top-level directory (`/backend`), or the exact path when
//     the baseline itself writes into that directory (`.github/`);
//   - at the root and looks like a fixture or generated file: ignores its exact path;
//   - any other root file (README.md): formats it in the baseline PR.
// Fixtures and generated files are never formatted. Failing files the baseline wrote itself are
// reported, never hidden.
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";

export const IGNORE_HEADER =
  "# Pre-existing code Prettier doesn't own (added by onboarding, AI-424)";

const FIXTURE =
  /(^|[/._-])(testdata|test-data|fixtures?|golden|goldens|snapshots?|__snapshots__|generated|gen|swagger|openapi)([/._-]|$)/i;

/** Whether a path looks like a test fixture or a generated file, which is never reformatted. */
export function isFixtureOrGenerated(file) {
  return FIXTURE.test(file);
}

/**
 * The files `prettier --list-different` reports: each stdout line, plus the `[error] <path>: …`
 * files it couldn't parse (broken or deliberately odd golden JSON). Sorted, without duplicates.
 */
export function prettierFailures(stdout = "", stderr = "") {
  const files = new Set();
  for (const line of stdout.split(/\r?\n/)) {
    const f = line.trim();
    if (f && !f.startsWith("[")) files.add(f);
  }
  for (const line of stderr.split(/\r?\n/)) {
    const m = /^\[error\] (.+?): /.exec(line.trim());
    if (m) files.add(m[1]);
  }
  return [...files].sort();
}

/** One `.prettierignore` line matching exactly `file` (or a directory), escaping gitignore syntax. */
export function ignoreLine(file) {
  const escaped = file.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`).replace(/ $/, "\\ ");
  return `/${escaped}`;
}

/**
 * What to do with Prettier's failing files. `preexisting` and `written` are sets of repo-relative
 * paths: tracked before the baseline, and written by it. Returns { ignore, format, own }: the
 * `.prettierignore` lines to add, the root files to format, and failing files the baseline wrote.
 */
export function prettierFit(failing, preexisting, written = new Set()) {
  const ignore = new Set();
  const format = [];
  const own = [];
  const writtenTops = new Set([...written].filter((p) => p.includes("/")).map(topDir));
  for (const file of failing) {
    if (!preexisting.has(file)) {
      own.push(file);
    } else if (file.includes("/")) {
      const top = topDir(file);
      ignore.add(writtenTops.has(top) ? ignoreLine(file) : ignoreLine(top));
    } else if (isFixtureOrGenerated(file)) {
      ignore.add(ignoreLine(file));
    } else {
      format.push(file);
    }
  }
  return { ignore: [...ignore].sort(), format: format.sort(), own: own.sort() };
}

function topDir(file) {
  return file.split("/")[0];
}

/** `text` with the `lines` it lacks appended once, under `IGNORE_HEADER`. */
export function appendIgnore(text, lines) {
  const have = new Set(text.split(/\r?\n/).map((l) => l.trim()));
  const missing = lines.filter((l) => !have.has(l));
  if (!missing.length) return text;
  const base = text && !text.endsWith("\n") ? `${text}\n` : text;
  const header = have.has(IGNORE_HEADER) ? [] : [`${base ? "\n" : ""}${IGNORE_HEADER}`];
  return `${base}${[...header, ...missing].join("\n")}\n`;
}

/**
 * Runs the fit in the cloned repo `dir` (after `pnpm install`), then `pnpm lint`. `run(cmd, args,
 * opts)` is a `spawnSync`-like runner returning { status, stdout, stderr }. Returns PR notes
 * ("- …" lines): what was ignored or formatted, and anything still failing.
 */
export function fitPrettier(dir, { preexisting, written, run }) {
  const opts = { cwd: dir, allowFail: true };
  const check = run("pnpm", ["exec", "prettier", "--list-different", "."], opts);
  const failing = prettierFailures(check.stdout ?? "", check.stderr ?? "");
  const { ignore, format, own } = prettierFit(failing, preexisting, written);
  const notes = [];
  if (ignore.length) {
    // One open file, created if missing, for the read and the append (no check-then-use: CodeQL).
    // appendIgnore only ever appends, so writing its tail is the whole change.
    const fd = openSync(path.join(dir, ".prettierignore"), "a+");
    try {
      const text = readFileSync(fd, "utf8");
      writeSync(fd, appendIgnore(text, ignore).slice(text.length));
    } finally {
      closeSync(fd);
    }
    notes.push(`- Prettier now ignores pre-existing ${list(ignore)} (\`.prettierignore\`).`);
  }
  if (format.length) {
    run("pnpm", ["exec", "prettier", "--write", "--", ...format], opts);
    notes.push(`- Formatted pre-existing ${list(format)} with Prettier.`);
  }
  if (own.length) notes.push(`- Baseline files Prettier rejects (a baseline bug): ${list(own)}.`);
  const lint = run("pnpm", ["lint"], opts);
  if (lint.status !== 0)
    notes.push("- `pnpm lint` still fails in this repo, so `check-lint` will be red: fix it here.");
  return notes;
}

function list(files) {
  return files.map((f) => `\`${f}\``).join(", ");
}
