#!/usr/bin/env node
// System security review coverage (AI-493). The weekly review once ran 26 s / 16 turns and found
// nothing across ~400 commits. This makes it prove what it examined, from the agent's own tool
// calls rather than its claims, and fail the run when it is shallow.
//
//   scope  --out <scope.json>             Required scope: security area files, open risks, entry
//                                         points, security-relevant files changed since the last
//                                         merged "Security: system review" commit. Also prints
//                                         it as a Markdown list for the agent (stdout).
//   check  --scope <scope.json> --log <execution.json> --root <workspace> [--report <file>]
//          [--run-url <url>]              Coverage from the agent's Read calls; writes the report
//                                         (docs/security/review-coverage.md); exit 1 below a floor.
//   stamp  [--date YYYY-MM-DD]            threat-model.md front matter: version = main's + 1,
//                                         last_reviewed, reviewed_by (deterministic, not the agent).
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RISK_ID, statusOf } from "./risks.mjs";

export const REVIEW_SUBJECT = "^Security: system review ";
export const THREAT_MODEL = "docs/security/threat-model.md";
export const REPORT = "docs/security/review-coverage.md";

/** Share of each scope the agent must Read. Changed files allow a few skipped (lockstep renames). */
export const FLOORS = { areas: 1, openRisks: 1, entryPoints: 1, changed: 0.8 };

const LABELS = {
  areas: "Security area files (`docs/security/*.md`)",
  openRisks: "Risk files not closed",
  entryPoints: "Entry points (routes, auth, workflows, IAM Terraform)",
  changed: "Security-relevant files changed since the last review",
};

const TEST_FILE = /(\.test\.|\.spec\.|testlib|__tests__|\/testing\/|\/fakes\/)/;
// Server code, CI and infra: where trust boundaries, credentials and entry points live.
const CHANGED = [
  /^apps\/(api|local-runner)\/src\/.+\.(ts|mjs|js)$/,
  /^packages\/(github|store)\/src\/.+\.ts$/,
  /^infra\/.+\.tf$/,
  /^\.github\/workflows\/.+\.ya?ml$/,
  /^platform\/actions\/.+\.(ya?ml|mjs|sh)$/,
  /(^|\/)Dockerfile[^/]*$/,
];
const SERVER_SRC = /^apps\/(api|local-runner)\/src\/.+\.ts$/;
const ROUTE = /\.(get|post|put|patch|delete|all|route)\(\s*["'`]\//;
const AUTH_FILE = /\/(auth|oauth|token)\.ts$/;
const IAM_TF =
  /google_[a-z_]*iam_|service_account|workload_identity|ingress|invoker|secret_manager/;

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" });
const lines = (s) => s.split("\n").filter(Boolean);
const sorted = (xs) => [...new Set(xs)].sort();

/**
 * Pure: the required scope from the tracked files, a file reader and the changed paths.
 * @param {{ files: string[], read: (path: string) => string, changed: string[], base: string | null }} input
 */
export function buildScope({ files, read, changed, base }) {
  const areas = files.filter((f) => /^docs\/security\/[^/]+\.md$/.test(f) && f !== REPORT);
  const openRisks = files.filter(
    (f) =>
      /^docs\/security\/risks\/[^/]+\.md$/.test(f) &&
      RISK_ID.test(f.slice(f.lastIndexOf("/") + 1, -3)) &&
      statusOf(read(f)) !== "closed",
  );
  const entryPoints = files.filter((f) => {
    if (TEST_FILE.test(f)) return false;
    if (/^\.github\/workflows\/.+\.ya?ml$/.test(f)) return true;
    if (/^infra\/.+\.tf$/.test(f)) return IAM_TF.test(read(f));
    if (SERVER_SRC.test(f)) return AUTH_FILE.test(f) || ROUTE.test(read(f));
    return false;
  });
  const tracked = new Set(files);
  const changedFiles = changed.filter(
    (f) => tracked.has(f) && !TEST_FILE.test(f) && CHANGED.some((re) => re.test(f)),
  );
  return {
    base,
    areas: sorted(areas),
    openRisks: sorted(openRisks),
    entryPoints: sorted(entryPoints),
    changed: sorted(changedFiles),
  };
}

/** The scope as the list the agent reads (one section per scope, every path). */
export function renderScope(scope) {
  const out = [
    "# Required scope for this review",
    "",
    "CI checks your Read calls against every path below; Grep and Glob don't count. Floors: " +
      Object.entries(FLOORS)
        .map(([k, v]) => `${k} ${Math.round(v * 100)}%`)
        .join(", ") +
      ". Below a floor the run fails and no PR opens.",
    "",
    `Changed since: ${scope.base ?? "no earlier merged review (last 35 days)"}`,
  ];
  for (const key of Object.keys(FLOORS)) {
    out.push("", `## ${key}: ${LABELS[key]} (${scope[key].length})`, "");
    for (const f of scope[key]) out.push(`- ${f}`);
  }
  return out.join("\n") + "\n";
}

/** The agent's SDK messages from claude-code-action's execution file (JSON array or JSON lines). */
export function parseLog(text) {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) return JSON.parse(trimmed);
  return lines(trimmed).map((l) => JSON.parse(l));
}

/** Repo-relative paths the agent opened with Read. */
export function readPaths(messages, root) {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const paths = new Set();
  for (const m of messages) {
    const content = m?.type === "assistant" ? m.message?.content : null;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== "tool_use" || block.name !== "Read") continue;
      const p = block.input?.file_path;
      if (typeof p !== "string") continue;
      paths.add(p.startsWith(prefix) ? p.slice(prefix.length) : p.replace(/^\.\//, ""));
    }
  }
  return paths;
}

/** Per scope: required, read, missed, ratio, floor, ok. */
export function coverage(scope, read) {
  const result = {};
  for (const [key, floor] of Object.entries(FLOORS)) {
    const required = scope[key];
    const missed = required.filter((f) => !read.has(f));
    const ratio = required.length === 0 ? 1 : (required.length - missed.length) / required.length;
    result[key] = {
      required: required.length,
      read: required.length - missed.length,
      missed,
      ratio,
      floor,
      ok: ratio >= floor,
    };
  }
  return result;
}

const pct = (r) => `${Math.floor(r * 100)}%`;

/** docs/security/review-coverage.md: written by CI after each review, never by the agent. */
export function renderReport({ cov, scope, date, runUrl, totalReads }) {
  const ok = Object.values(cov).every((c) => c.ok);
  const out = [
    "---",
    `last_run: ${date}`,
    `result: ${ok ? "pass" : "shallow"}`,
    "---",
    "",
    "# System security review coverage",
    "",
    "Written by CI after each system security review (AI-493: coverage proof), from the agent's own Read calls; the agent never edits it. A run below a floor fails and opens no PR.",
    "",
    `- Changed since: ${scope.base ? `\`${scope.base.slice(0, 8)}\` (last merged review)` : "no earlier merged review (last 35 days)"}`,
    `- Files read in total: ${totalReads}`,
    ...(runUrl ? [`- Run: ${runUrl}`] : []),
    "",
    "| Scope | Required | Read | Coverage | Floor |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const [key, c] of Object.entries(cov)) {
    out.push(
      `| ${LABELS[key]} | ${c.required} | ${c.read} | ${pct(c.ratio)}${c.ok ? "" : " ✗"} | ${pct(c.floor)} |`,
    );
  }
  const missed = Object.entries(cov).flatMap(([key, c]) => c.missed.map((f) => `${key}: ${f}`));
  if (missed.length > 0) {
    out.push("", `Not read (${missed.length}${missed.length > 25 ? ", first 25" : ""}):`, "");
    for (const m of missed.slice(0, 25)) out.push(`- ${m}`);
  }
  return out.join("\n") + "\n";
}

/** threat-model.md front matter: version = base's + 1, last_reviewed, reviewed_by. */
export function stampFrontMatter(text, baseVersion, date) {
  const version = Number.isInteger(baseVersion) ? baseVersion + 1 : 1;
  const set = (s, key, value) =>
    new RegExp(`^${key}:.*$`, "m").test(s.split("\n---")[0])
      ? s.replace(new RegExp(`^${key}:.*$`, "m"), `${key}: ${value}`)
      : s.replace(/^---\n/, `---\n${key}: ${value}\n`);
  let out = text;
  out = set(out, "version", version);
  out = set(out, "last_reviewed", date);
  out = set(out, "reviewed_by", "system security review");
  return out;
}

export const versionOf = (text) => {
  const m = text.match(/^---\n[\s\S]*?^version:\s*(\d+)\s*$/m);
  return m ? Number(m[1]) : null;
};

function arg(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

function main(argv) {
  const cmd = argv[0];
  const cwd = process.cwd();
  const today = arg(argv, "--date") ?? new Date().toISOString().slice(0, 10);
  if (cmd === "scope") {
    const base =
      git(["log", "-1", "--format=%H", `--grep=${REVIEW_SUBJECT}`, "HEAD"], cwd).trim() || null;
    const range = base
      ? ["diff", "--name-only", "--diff-filter=AMR", base, "HEAD"]
      : ["log", "--since=35 days ago", "--name-only", "--format="];
    const scope = buildScope({
      files: lines(git(["ls-files"], cwd)),
      read: (f) => readFileSync(f, "utf8"),
      changed: sorted(lines(git(range, cwd))),
      base,
    });
    writeFileSync(arg(argv, "--out") ?? "scope.json", JSON.stringify(scope, null, 2));
    process.stdout.write(renderScope(scope));
    return 0;
  }
  if (cmd === "check") {
    const scope = JSON.parse(readFileSync(arg(argv, "--scope"), "utf8"));
    const read = readPaths(
      parseLog(readFileSync(arg(argv, "--log"), "utf8")),
      arg(argv, "--root") ?? cwd,
    );
    const cov = coverage(scope, read);
    const report = renderReport({
      cov,
      scope,
      date: today,
      runUrl: arg(argv, "--run-url"),
      totalReads: read.size,
    });
    const out = arg(argv, "--report");
    if (out) writeFileSync(out, report);
    process.stdout.write(report);
    const failed = Object.entries(cov).filter(([, c]) => !c.ok);
    for (const [key, c] of failed) {
      process.stderr.write(
        `::error title=system-security-review::Shallow review: ${key} ${pct(c.ratio)} read, floor ${pct(c.floor)} (${c.missed.length} not read).\n`,
      );
    }
    return failed.length > 0 ? 1 : 0;
  }
  if (cmd === "stamp") {
    let baseText = "";
    try {
      baseText = git(["show", `HEAD:${THREAT_MODEL}`], cwd);
    } catch {
      // No committed threat model yet: version starts at 1.
    }
    const text = readFileSync(THREAT_MODEL, "utf8");
    writeFileSync(THREAT_MODEL, stampFrontMatter(text, versionOf(baseText), today));
    return 0;
  }
  process.stderr.write("usage: security-review-coverage.mjs scope|check|stamp (see the header)\n");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
