#!/usr/bin/env node
// Before-and-after table for UI PRs (AI-353). `pnpm screenshots:table` lists every stored
// screenshot the branch changes against its base and prints a Markdown table: one row per image,
// the base commit's raw file beside the head commit's. URLs are pinned to commit SHAs, so the
// table stays true after the branch is deleted. `--write` puts the table into the PR description
// (between the markers below) with `gh`; `--base <branch>` picks the base (default: the PR's).
//
// `--ci <base-ref>` is the UI screenshots check's step (AI-417; before that, a rule of the
// release-note check): on a PR's merge commit it prints the table to the job summary, built from
// the diff itself, and warns when the description's table is missing or behind. It never fails.
// The description is untrusted text: `parseTable` accepts only rows of the exact shape
// `formatRow` writes, and nothing from it reaches a shell.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const START = "<!-- before-after:start -->";
export const END = "<!-- before-after:end -->";
const HEADING = "## Before and after";

/** A stored screenshot: a PNG inside a Playwright `__screenshots__` folder. */
export function isStoredImage(path) {
  return /(^|\/)__screenshots__\/.+\.png$/.test(path);
}

/** A path safe to print and to put in a URL: no `..`, no spaces, pipes or control characters. */
export const SAFE_PATH = /^(?!.*\.\.)[A-Za-z0-9._/-]+\.png$/;
const SHA = /^[0-9a-f]{40}$/;
const OWNER = /^[A-Za-z0-9-]+$/;
const REPO = /^[A-Za-z0-9._-]+$/;

/** The raw file URL of `path` at commit `sha`. */
export function rawUrl({ owner, repo }, sha, path) {
  return `https://raw.githubusercontent.com/${owner}/${repo}/${sha}/${path}`;
}

/**
 * Rows for the changed stored images. `files`: `{ path, status }` with status `added`,
 * `modified` or `removed` (a rename is a removal plus an addition). Sorted by path.
 */
export function rowsFor(files) {
  return files
    .filter((f) => isStoredImage(f.path) && SAFE_PATH.test(f.path))
    .filter((f) => ["added", "modified", "removed"].includes(f.status))
    .map((f) => ({ path: f.path, status: f.status }))
    .sort((a, b) => a.path.localeCompare(b.path));
}

function formatRow(repo, baseSha, headSha, { path, status }) {
  const before = status === "added" ? "new" : `![before](${rawUrl(repo, baseSha, path)})`;
  const after = status === "removed" ? "removed" : `![after](${rawUrl(repo, headSha, path)})`;
  return `| \`${path}\` | ${before} | ${after} |`;
}

/** The table section (markers included), or null when no stored image changed. */
export function buildTable({ owner, repo, baseSha, headSha, files }) {
  if (!OWNER.test(owner) || !REPO.test(repo)) throw new Error(`bad repo: ${owner}/${repo}`);
  if (!SHA.test(baseSha) || !SHA.test(headSha)) throw new Error("base and head must be full SHAs");
  const rows = rowsFor(files);
  if (rows.length === 0) return null;
  return [
    START,
    HEADING,
    "",
    "| Screen | Before | After |",
    "| --- | --- | --- |",
    ...rows.map((r) => formatRow({ owner, repo }, baseSha, headSha, r)),
    END,
  ].join("\n");
}

const CELL_URL =
  /^!\[(before|after)\]\(https:\/\/raw\.githubusercontent\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)\/([0-9a-f]{40})\/([A-Za-z0-9._/-]+\.png)\)$/;
const ROW = /^\| `([^`|]+)` \| ([^|]+) \| ([^|]+) \|$/;

function parseCell(cell, side, path) {
  const literal = side === "before" ? "new" : "removed";
  if (cell === literal) return { present: false };
  const m = CELL_URL.exec(cell);
  if (!m || m[1] !== side || m[5] !== path) return null;
  return { present: true, owner: m[2], repo: m[3], sha: m[4] };
}

/**
 * The rows of the table in a PR description, or null when there is no table. Only exact rows
 * count: a row whose path or URLs don't match the shape `buildTable` writes is reported in
 * `invalid` and never used.
 */
export function parseTable(body) {
  const text = String(body ?? "");
  const start = text.indexOf(START);
  const end = text.indexOf(END, start + START.length);
  if (start === -1 || end === -1) return null;
  const rows = [];
  const invalid = [];
  for (const raw of text.slice(start + START.length, end).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith("| `")) continue;
    const m = ROW.exec(line);
    const path = m?.[1];
    if (!m || !path || !SAFE_PATH.test(path) || !isStoredImage(path)) {
      invalid.push(line.slice(0, 120));
      continue;
    }
    const before = parseCell(m[2].trim(), "before", path);
    const after = parseCell(m[3].trim(), "after", path);
    if (!before || !after || (!before.present && !after.present)) {
      invalid.push(line.slice(0, 120));
      continue;
    }
    rows.push({ path, before, after });
  }
  return { rows, invalid };
}

/** `body` with its table replaced by `table` (appended when absent; removed when null). */
export function replaceSection(body, table) {
  const text = String(body ?? "");
  const start = text.indexOf(START);
  const end = text.indexOf(END, start + START.length);
  if (start !== -1 && end !== -1) {
    const before = text.slice(0, start).replace(/\s+$/, "");
    const after = text.slice(end + END.length).replace(/^\s+/, "");
    return [before, table, after].filter(Boolean).join("\n\n");
  }
  return table ? `${text.replace(/\s+$/, "")}\n\n${table}` : text;
}

/** `owner/repo` from a GitHub remote URL (https or ssh). */
export function repoOfRemote(url) {
  const m = /github\.com[:/]([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim());
  if (!m) throw new Error(`not a GitHub remote: ${url}`);
  return { owner: m[1], repo: m[2] };
}

/** `git diff --name-status` output as `{ path, status }`; renames become removed + added. */
export function filesOfNameStatus(out) {
  const files = [];
  for (const line of out.split("\n").filter(Boolean)) {
    const [code, a, b] = line.split("\t");
    if (code?.startsWith("R") || code?.startsWith("C")) {
      if (code.startsWith("R")) files.push({ path: a, status: "removed" });
      files.push({ path: b, status: "added" });
    } else if (code === "A") files.push({ path: a, status: "added" });
    else if (code === "D") files.push({ path: a, status: "removed" });
    else files.push({ path: a, status: "modified" });
  }
  return files;
}

const HOW_TO = "run `pnpm screenshots:table --write` after pushing";

/**
 * What the UI screenshots check says about a PR (AI-417). `files`: the PR's changed files
 * (`{ path, status }`); `body`: the PR description (untrusted); `uiSrc`: the web app's source
 * folder. Warnings only: a missing or stale table never fails the check.
 * @returns {{ summary: string | null, warnings: string[] }}
 */
export function ciReport({ owner, repo, baseSha, headSha, files, body, uiSrc, isPrivate }) {
  const images = files.filter((f) => isStoredImage(f.path));
  if (images.length === 0) {
    const src = `${uiSrc.replace(/\/+$/, "")}/`;
    return {
      summary: null,
      warnings: files.some((f) => f.path.startsWith(src))
        ? [
            `Before and after: this PR changes ${src} but no stored screenshot. If a screen changed, update or add its screenshot.`,
          ]
        : [],
    };
  }
  if (isPrivate) {
    return {
      summary: "Before and after: skipped, raw image URLs need a public repo.",
      warnings: [],
    };
  }
  const warnings = [];
  // File names are the PR author's: only safe ones are printed or linked (`rowsFor`).
  const unsafe = images.filter((f) => !SAFE_PATH.test(f.path)).length;
  if (unsafe > 0) {
    warnings.push(
      `Before and after: ${unsafe} stored screenshot name(s) use characters outside A-Z a-z 0-9 . _ / - and are not shown; rename them.`,
    );
  }
  const shown = rowsFor(files).filter((r) => r.status !== "removed");
  const table = parseTable(body);
  if (table === null) {
    warnings.push(
      `Before and after: ${images.length} stored screenshot(s) changed and the PR description has no table; ${HOW_TO}.`,
    );
  } else if (
    shown.some((r) => !table.rows.some((t) => t.path === r.path && t.after.sha === headSha))
  ) {
    warnings.push(`Before and after: the PR description's table is behind the head; ${HOW_TO}.`);
  }
  return { summary: buildTable({ owner, repo, baseSha, headSha, files }), warnings };
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const gh = (args, input) =>
  execFileSync("gh", args, { encoding: "utf8", ...(input === undefined ? {} : { input }) }).trim();

function baseBranch(argv) {
  const i = argv.indexOf("--base");
  if (i !== -1 && argv[i + 1]) return argv[i + 1];
  try {
    return gh(["pr", "view", "--json", "baseRefName", "-q", ".baseRefName"]);
  } catch {
    return "main";
  }
}

/** `--ci <base-ref>`: HEAD is the PR's merge commit, so its second parent is the PR's head. */
function ci(baseRef) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const [owner, repo] = String(process.env.GITHUB_REPOSITORY ?? "").split("/");
  const baseSha = git("rev-parse", baseRef);
  const { summary, warnings } = ciReport({
    owner,
    repo,
    baseSha,
    headSha: git("rev-parse", "HEAD^2"),
    files: filesOfNameStatus(git("diff", "--name-status", "-M", baseSha, "HEAD")),
    body: event.pull_request?.body,
    uiSrc: process.env.UI_SRC || "apps/web/src",
    isPrivate: event.repository?.private !== false,
  });
  for (const w of warnings) process.stdout.write(`::warning::${w}\n`);
  const out = [summary, ...warnings].filter(Boolean).join("\n\n");
  if (out && process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${out}\n`);
  if (!out) process.stdout.write("Before and after: no stored screenshot changed.\n");
}

function main(argv) {
  const ciAt = argv.indexOf("--ci");
  if (ciAt !== -1) {
    // Never fails the check: a table that can't be built is a warning.
    try {
      ci(argv[ciAt + 1] || "HEAD^1");
    } catch (err) {
      const text = (err instanceof Error ? err.message : String(err)).replace(/[\r\n]+/g, " ");
      process.stdout.write(`::warning::Before and after: not built (${text.slice(0, 200)})\n`);
    }
    return;
  }
  const base = baseBranch(argv);
  const repo = repoOfRemote(git("remote", "get-url", "origin"));
  const headSha = git("rev-parse", "HEAD");
  const baseSha = git("merge-base", "HEAD", `origin/${base}`);
  const files = filesOfNameStatus(git("diff", "--name-status", "-M", baseSha, headSha));
  const table = buildTable({ ...repo, baseSha, headSha, files });
  if (git("branch", "-r", "--contains", headSha) === "") {
    process.stderr.write("Push first: the after images are raw files of a commit on GitHub.\n");
  }
  process.stdout.write(`${table ?? "No stored screenshots changed."}\n`);
  if (!argv.includes("--write")) return;
  const body = gh(["pr", "view", "--json", "body", "-q", ".body"]);
  gh(["pr", "edit", "--body-file", "-"], replaceSection(body, table));
  process.stderr.write("PR description updated.\n");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
