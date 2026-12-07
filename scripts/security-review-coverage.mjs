#!/usr/bin/env node
// System security review coverage (AI-493). The weekly review once ran 26 s / 16 turns and found
// nothing across ~400 commits. This makes it prove what it examined, from the agent's own tool
// calls rather than its claims, and fail the run when it is shallow.
//
//   scope  --out <scope.json> [--profile platform|managed]
//                                         Required scope: security area files, open risks, entry
//                                         points, security-relevant files changed since the last
//                                         merged "Security: system review" commit. Also prints
//                                         it as a Markdown list for the agent (stdout).
//   check  --scope <scope.json> --log <execution.json> --root <workspace> [--report <file>]
//          [--run-url <url>]              Coverage from the agent's Read calls; writes the report
//                                         (docs/security/review-coverage.md); exit 1 below a floor.
//                                         The report ends with a machine-readable block (AI-583):
//                                         coverage and the open risks, for the control plane's
//                                         system review record, read once when the PR merges.
//   stamp  [--date YYYY-MM-DD]            threat-model.md front matter: version = main's + 1,
//                                         last_reviewed, reviewed_by (deterministic, not the agent).
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { RISK_ID, RISKS_DIR, SEVERITIES, compareIds, parseRisk, statusOf } from "./risks.mjs";

/** A merged review's subject exactly (squash adds " (#n)"); never a line in a commit body. */
export const REVIEW_SUBJECT = /^Security: system review \d{4}-\d{2}-\d{2}( \(#\d+\))?$/;

/** The newest commit whose subject is a merged review, from `git log --format=%H%x09%s`. */
export function lastReviewCommit(logText) {
  for (const line of lines(logText)) {
    const tab = line.indexOf("\t");
    if (tab > 0 && REVIEW_SUBJECT.test(line.slice(tab + 1))) return line.slice(0, tab);
  }
  return null;
}
export const THREAT_MODEL = "docs/security/threat-model.md";
export const REPORT = "docs/security/review-coverage.md";

/** Share of each scope the agent must Read. Changed files allow a few skipped (lockstep renames). */
export const FLOORS = { areas: 1, openRisks: 1, entryPoints: 1, changed: 0.8 };
/** Changed files one run must cover; the rest (least churn first) are listed, not required. */
export const MAX_CHANGED = 120;
/** Entry points one run must cover (AI-491: a large managed repo); the rest are listed. */
export const MAX_ENTRY_POINTS = 150;
/** A Read with a smaller `limit` (lines) doesn't count: one line proves nothing. */
export const MIN_READ_LINES = 50;

const LABELS = {
  areas: "Security area files (`docs/security/*.md`)",
  openRisks: "Risk files not closed",
  entryPoints: "Entry points (routes, auth, workflows, IAM Terraform)",
  changed: "Security-relevant files changed since the last review",
};

const TEST_FILE = /(\.test\.|\.spec\.|testlib|__tests__|\/testing\/|\/fakes\/)/;
const WORKFLOW = /^\.github\/workflows\/.+\.ya?ml$/;
const ROUTE = /\.(get|post|put|patch|delete|all|route)\(\s*["'`]\//;
const IAM_TF =
  /google_[a-z_]*iam_|service_account|workload_identity|ingress|invoker|secret_manager/;
const SOURCE = /\.(ts|tsx|js|jsx|mjs|cjs|go|py|cs|java|rb|php|rs)$/;
// Vendored, built or generated code: nobody reviews it by hand.
const GENERATED_DIR =
  /(^|\/)(node_modules|vendor|third_party|dist|build|out|coverage|generated|__generated__)\//;
const GENERATED_FILE = /\.(gen|generated|min)\.[a-z]+$/;
const generated = (f) => GENERATED_DIR.test(f) || GENERATED_FILE.test(f);

/**
 * Which files count, per repo layout. `platform`: this repo (server code, CI, infra: where trust
 * boundaries, credentials and entry points live). `managed`: any managed repo (AI-491), whose
 * layout we don't know: every source file, Terraform, workflows and Dockerfiles.
 */
export const PROFILES = {
  platform: {
    changed: [
      /^apps\/(api|local-runner)\/src\/.+\.(ts|mjs|js)$/,
      /^packages\/(github|store)\/src\/.+\.ts$/,
      /^infra\/.+\.tf$/,
      WORKFLOW,
      /^platform\/actions\/.+\.(ya?ml|mjs|sh)$/,
      /(^|\/)Dockerfile[^/]*$/,
    ],
    terraform: /^infra\/.+\.tf$/,
    server: /^apps\/(api|local-runner)\/src\/.+\.ts$/,
    authFile: /\/(auth|oauth|token)\.ts$/,
    routeFile: null,
  },
  managed: {
    changed: [SOURCE, /\.tf$/, WORKFLOW, /(^|\/)Dockerfile[^/]*$/],
    terraform: /\.tf$/,
    server: SOURCE,
    authFile: /(^|\/)(auth|oauth|token|middleware)\.[a-z]+$/,
    // Next.js-style route handlers and API pages.
    routeFile: /(^|\/)(app\/(.+\/)?route|pages\/api\/.+)\.[a-z]+$/,
  },
};

const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8" });
const lines = (s) => s.split("\n").filter(Boolean);
const sorted = (xs) => [...new Set(xs)].sort();

/**
 * Pure: the required scope from the tracked files, a file reader and the changed paths.
 * `changed` is ordered most churn first; past MAX_CHANGED the rest go to `overflow`.
 * @param {{ files: string[], read: (path: string) => string, changed: string[], base: string | null, profile?: keyof typeof PROFILES }} input
 */
export function buildScope({ files, read, changed, base, profile = "platform" }) {
  const p = PROFILES[profile];
  if (!p) throw new Error(`unknown profile ${profile} (${Object.keys(PROFILES).join(", ")})`);
  const areas = files.filter((f) => /^docs\/security\/[^/]+\.md$/.test(f) && f !== REPORT);
  const openRisks = files.filter(
    (f) =>
      /^docs\/security\/risks\/[^/]+\.md$/.test(f) &&
      RISK_ID.test(f.slice(f.lastIndexOf("/") + 1, -3)) &&
      statusOf(read(f)) !== "closed",
  );
  const entryPoints = files.filter((f) => {
    if (TEST_FILE.test(f) || (profile === "managed" && generated(f))) return false;
    if (WORKFLOW.test(f)) return true;
    if (p.terraform.test(f)) return IAM_TF.test(read(f));
    if (p.server.test(f)) {
      return p.authFile.test(f) || p.routeFile?.test(f) === true || ROUTE.test(read(f));
    }
    return false;
  });
  const tracked = new Set(files);
  const changedFiles = [...new Set(changed)].filter(
    (f) =>
      tracked.has(f) &&
      !TEST_FILE.test(f) &&
      !(profile === "managed" && generated(f)) &&
      p.changed.some((re) => re.test(f)),
  );
  // Past the cap, workflows and IAM Terraform first, then auth files, then routes.
  const rank = (f) => (WORKFLOW.test(f) ? 0 : p.terraform.test(f) ? 1 : p.authFile.test(f) ? 2 : 3);
  const ranked = sorted(entryPoints).sort((a, b) => rank(a) - rank(b));
  return {
    base,
    areas: sorted(areas),
    openRisks: sorted(openRisks),
    entryPoints: sorted(ranked.slice(0, MAX_ENTRY_POINTS)),
    entryOverflow: sorted(ranked.slice(MAX_ENTRY_POINTS)),
    changed: sorted(changedFiles.slice(0, MAX_CHANGED)),
    overflow: sorted(changedFiles.slice(MAX_CHANGED)),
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
  const overflow = scope.overflow ?? [];
  if (overflow.length > 0) {
    out.push(
      "",
      `## Also changed, over the ${MAX_CHANGED}-file cap (${overflow.length}): read if turns allow`,
      "",
    );
    for (const f of overflow) out.push(`- ${f}`);
  }
  const entryOverflow = scope.entryOverflow ?? [];
  if (entryOverflow.length > 0) {
    out.push(
      "",
      `## Also entry points, over the ${MAX_ENTRY_POINTS}-file cap (${entryOverflow.length}): read if turns allow`,
      "",
    );
    for (const f of entryOverflow) out.push(`- ${f}`);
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

const contentOf = (messages, role) =>
  messages
    .filter((m) => m?.type === role && Array.isArray(m.message?.content))
    .flatMap((m) => m.message.content)
    .filter((b) => b && typeof b === "object");

/**
 * Repo-relative paths the agent read: Read calls whose result came back without an error and
 * that asked for at least MIN_READ_LINES lines (no `limit` means the whole file). Same SDK
 * message shape as `scripts/executor-sandbox.mjs` reads from the executor's execution file.
 */
export function readPaths(messages, root) {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const ok = new Set(
    contentOf(messages, "user")
      .filter((b) => b.type === "tool_result" && b.is_error !== true)
      .map((b) => b.tool_use_id),
  );
  const paths = new Set();
  for (const block of contentOf(messages, "assistant")) {
    if (block.type !== "tool_use" || block.name !== "Read" || !ok.has(block.id)) continue;
    const p = block.input?.file_path;
    const limit = block.input?.limit;
    if (typeof p !== "string") continue;
    if (limit !== undefined && !(Number(limit) >= MIN_READ_LINES)) continue;
    paths.add(p.startsWith(prefix) ? p.slice(prefix.length) : p.replace(/^\.\//, ""));
  }
  return paths;
}

/** How the agent's session ended: the SDK result message's subtype and turns. */
export function sessionEnd(messages) {
  const r = [...messages].reverse().find((m) => m?.type === "result");
  return { subtype: r?.subtype ?? "", turns: Number.isInteger(r?.num_turns) ? r.num_turns : null };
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
export function renderReport({ cov, scope, date, runUrl, totalReads, end, openRisks = [] }) {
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
    ...(end
      ? [
          `- Agent session: ${end.subtype || "no result"}${end.turns === null ? "" : `, ${end.turns} turns`}`,
        ]
      : []),
    ...((scope.overflow ?? []).length > 0
      ? [
          `- Changed files over the ${MAX_CHANGED}-file cap (least churn, not required): ${scope.overflow.length}`,
        ]
      : []),
    ...((scope.entryOverflow ?? []).length > 0
      ? [
          `- Entry points over the ${MAX_ENTRY_POINTS}-file cap (routes last, not required): ${scope.entryOverflow.length}`,
        ]
      : []),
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
  out.push("", recordBlock(cov, openRisks));
  return out.join("\n") + "\n";
}

/** Open risks the record block lists at most (worst first); the rest are only counted. */
export const RECORD_RISKS_MAX = 100;
/** A risk's title in the block: the start of its **Risk:** paragraph, at most this long. */
const RECORD_TITLE_MAX = 200;
export const RECORD_START = "<!-- system-review-record";

/**
 * Risk files with status `open` (mitigated, accepted and closed ones are not findings), worst
 * first, as `{ id, severity, title }`. A malformed file is skipped: `risks.mjs` fails CI on it.
 * @param {{ name: string, text: string }[]} files
 */
export function openRiskList(files) {
  const out = [];
  for (const { name, text } of files) {
    if (!RISK_ID.test(name.replace(/\.md$/, ""))) continue;
    let r;
    try {
      r = parseRisk(name, text);
    } catch {
      continue;
    }
    if (r.status !== "open") continue;
    const flat = r.risk.replace(/\s+/g, " ").trim();
    const title = flat.length > RECORD_TITLE_MAX ? `${flat.slice(0, RECORD_TITLE_MAX - 1)}…` : flat;
    out.push({ id: r.id, severity: r.severity, title });
  }
  const rank = (s) => SEVERITIES.indexOf(s);
  return out.sort((a, b) => rank(a.severity) - rank(b.severity) || compareIds(a.id, b.id));
}

/**
 * AI-583 (ADR-0218): the block the control plane reads when the review PR merges: coverage per
 * scope and the open risks (capped). JSON inside an HTML comment, with `<` and `>` escaped so
 * risk text can never close the comment; Markdown renderers hide it.
 */
export function recordBlock(cov, openRisks) {
  const record = {
    version: 1,
    coverage: Object.entries(cov).map(([scope, c]) => ({
      scope,
      label: LABELS[scope],
      required: c.required,
      read: c.read,
      floor: c.floor,
    })),
    openRisks: openRisks.slice(0, RECORD_RISKS_MAX),
    openRisksTotal: openRisks.length,
    openRisksBySeverity: Object.fromEntries(
      SEVERITIES.map((sev) => [sev, openRisks.filter((r) => r.severity === sev).length]),
    ),
  };
  const json = JSON.stringify(record).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
  return `${RECORD_START}\n${json}\n-->`;
}

/** The repo's risk files under `root`, for `openRiskList`; none when the folder is missing. */
function riskFiles(root) {
  const dir = join(root, RISKS_DIR);
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".md"));
  } catch {
    return [];
  }
  return names.map((name) => ({ name, text: readFileSync(join(dir, name), "utf8") }));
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

// --numstat lines: "added<TAB>deleted<TAB>path" ("-" for binary); a log repeats paths, so sum.
// --no-renames: a rename prints "{old => new}", which matches no tracked path; as add + delete,
// the new path is kept.
export const numstat = (range) => [
  range[0],
  "--numstat",
  "--no-renames",
  ...range.slice(1).filter((a) => a !== "--name-only"),
];
export function byChurn(text) {
  const churn = new Map();
  for (const line of lines(text)) {
    const [a, d, path] = line.split("\t");
    if (!path) continue;
    churn.set(path, (churn.get(path) ?? 0) + (Number(a) || 0) + (Number(d) || 0));
  }
  return [...churn].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([p]) => p);
}

function arg(argv, name) {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
}

function main(argv) {
  const cmd = argv[0];
  const cwd = process.cwd();
  const today = arg(argv, "--date") ?? new Date().toISOString().slice(0, 10);
  if (cmd === "scope") {
    const base = lastReviewCommit(git(["log", "--format=%H%x09%s", "HEAD"], cwd));
    const range = base
      ? ["diff", "--name-only", "--diff-filter=AMR", base, "HEAD"]
      : ["log", "--since=35 days ago", "--name-only", "--format="];
    const scope = buildScope({
      files: lines(git(["ls-files"], cwd)),
      read: (f) => readFileSync(f, "utf8"),
      changed: byChurn(git(numstat(range), cwd)),
      base,
      profile: arg(argv, "--profile") ?? "platform",
    });
    writeFileSync(arg(argv, "--out") ?? "scope.json", JSON.stringify(scope, null, 2));
    process.stdout.write(renderScope(scope));
    return 0;
  }
  if (cmd === "check") {
    const scope = JSON.parse(readFileSync(arg(argv, "--scope"), "utf8"));
    const messages = parseLog(readFileSync(arg(argv, "--log"), "utf8"));
    const root = arg(argv, "--root") ?? cwd;
    const read = readPaths(messages, root);
    const end = sessionEnd(messages);
    const cov = coverage(scope, read);
    const report = renderReport({
      cov,
      scope,
      date: today,
      runUrl: arg(argv, "--run-url"),
      totalReads: read.size,
      end,
      openRisks: openRiskList(riskFiles(root)),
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
    if (failed.length > 0 && end.subtype && end.subtype !== "success") {
      process.stderr.write(
        `::error title=system-security-review::The agent's session ended with "${end.subtype}" (turn or time cap, or an error); raise the cap or re-run.\n`,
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
