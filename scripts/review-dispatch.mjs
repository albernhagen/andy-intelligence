#!/usr/bin/env node
/* global fetch, AbortSignal, Buffer, URL */
// PR reviews started from main (AI-1433, ADR-0715): the steps of `review-dispatch-run.yml`. Every
// line that runs is the platform's main. The PR arrives only as git objects and as files under
// `.review/`; it is never checked out, so nothing in it can be run or read as its repo's rules.
// The working directory is main of the repo under review, a managed one too (AI-1521, ADR-0773).
// The procedures, their schemas and the baseline manifest come from the platform, next to this file.
//
// Usage: node scripts/review-dispatch.mjs <step>
//   record   asks the control plane which commit to review and what the last review said, fetches
//            that commit, and settles what needs no agent (docs only, a clean merge of the base).
//            Names the platform-managed files the PR changed (ADR-0562). Env: DISPATCH_ID,
//            PR_NUMBER, CONTROL_PLANE_URL and the Actions OIDC variables.
//   prepare  writes one reviewer's inputs to .review/. Env: ROLE, PR_NUMBER, HEAD_SHA, BASE_REF,
//            PREVIOUS (its last review, a JSON string), GH_TOKEN (read only).
//   collect  passes the agent's answer on as this job's outputs, also one that finished past its
//            turn limit (AI-1447). Env: ROLE, FINDINGS, EXECUTION_FILE, OUTCOME, MAX_TURNS.
//   report   turns both answers into verdicts and posts them. Env: DISPATCH_ID, HEAD_SHA,
//            CHANGED_MANAGED, CONTROL_PLANE_URL, the OIDC variables, and per reviewer SETTLED_*,
//            FINDINGS_*, USAGE_*, PACKAGES_*.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { overLimitFindings } from "./review-answer.mjs";
import { decide, gitRunner, reviewedSha } from "./review-carry.mjs";
import { verdictReport } from "./review-findings.mjs";
import { evaluate, parseFindings, ROLES, usageLine } from "./review-gate.mjs";
import { readResult } from "./review-packages.mjs";
import { platformPaths } from "./review-platform.mjs";
import { REPORT_LINK } from "./review-report.mjs";
import { isDocsOnly } from "./review-scope.mjs";

export const REVIEWERS = ["security", "adversarial"];
/** The platform's files, at the commit this script runs from; never the reviewed repo's. */
const PLATFORM = fileURLToPath(new URL("..", import.meta.url));
const APP = "andy-intelligence-control[bot]";
const SHA = /^[0-9a-f]{40}$/;
/** Starts the App's comments with these reviews (AI-1518, `reviewMainComment`). */
const OWN_COMMENT = /^<!-- (security|adversarial)-review-main -->/;
const TIMEOUT_MS = 15_000;
/** Taking the results also records findings and writes two checks and two comments. */
const REPORT_TIMEOUT_MS = 60_000;
/** The control plane saves the run's id right after starting it; until then it answers 409. */
const STARTING_TRIES = 24;
const STARTING_WAIT_MS = 5_000;
/** Caps (ADR-0028), in bytes unless said otherwise. */
export const CAPS = {
  diff: 120_000,
  discussion: 50_000,
  headFile: 500_000,
  headFiles: 2_000_000,
  /** The agent's answer travels in an environment variable, which holds 128 KB. */
  findings: 100_000,
  /** Characters of one review's text; it travels the same way. */
  body: 40_000,
};

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"];
const notLocks = LOCKFILES.map((l) => `:(glob,exclude)**/${l}`);
/** Trust-sensitive paths come first in the diff and Markdown last, so a cap cuts docs first. */
const SENSITIVE_DIRS = [".github", "platform", "scripts", "infra", "template", ".claude"];
const SENSITIVE_GLOBS = ["**/package.json", "**/AGENTS.md", "**/CLAUDE.md", "**/*.tf"];
const SENSITIVE = [...SENSITIVE_DIRS, "lefthook.yml", ...SENSITIVE_GLOBS.map((g) => `:(glob)${g}`)];
const NOT_SENSITIVE = [
  ...SENSITIVE_DIRS.map((d) => `:(exclude)${d}`),
  ":(exclude)lefthook.yml",
  ...SENSITIVE_GLOBS.map((g) => `:(glob,exclude)${g}`),
];
/** Diffs never run a program a repository's settings name. */
const DIFF = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];

const warn = (text) => process.stdout.write(`::warning title=review-dispatch::${text}\n`);

// ── the control plane ────────────────────────────────────────────────────────

async function controlPlane(env, method, body, fetcher) {
  const base = env.CONTROL_PLANE_URL;
  if (!/^[0-9a-f-]{36}$/.test(env.DISPATCH_ID ?? "")) throw new Error("not a review record id");
  const issued = await fetcher(
    `${env.ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(base)}`,
    {
      headers: { authorization: `bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  );
  if (!issued.ok) throw new Error(`no Actions OIDC token (HTTP ${issued.status})`);
  const { value } = await issued.json();
  return fetcher(new URL(`/review/dispatch/${env.DISPATCH_ID}`, base), {
    method,
    headers: { authorization: `Bearer ${value}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(body ? REPORT_TIMEOUT_MS : TIMEOUT_MS),
  });
}

/** The record this run was started for; throws when the control plane doesn't give it one. */
export async function readRecord(env, { fetcher = fetch, wait = sleep } = {}) {
  for (let tries = 1; ; tries++) {
    const res = await controlPlane(env, "GET", null, fetcher);
    if (res.status === 409 && tries < STARTING_TRIES) {
      await wait(STARTING_WAIT_MS);
      continue;
    }
    if (!res.ok) throw new Error(`the control plane answered HTTP ${res.status}`);
    const record = await res.json();
    if (String(record.pullNumber) !== env.PR_NUMBER) throw new Error("the record is another PR's");
    if (!SHA.test(record.headSha) || !/^[\w./-]{1,255}$/.test(record.baseRef)) {
      throw new Error("the record names no commit");
    }
    return record;
  }
}

// ── the PR's commit ──────────────────────────────────────────────────────────

/** Fetches the PR's commits as objects, checks they are the recorded ones; returns the base. */
export function fetchPull(git, { pr, headSha, baseRef }) {
  if (!/^[1-9][0-9]{0,8}$/.test(String(pr)) || !SHA.test(headSha)) throw new Error("bad PR or SHA");
  git(["fetch", "--no-tags", "--quiet", "origin", `refs/pull/${pr}/head`]);
  const fetched = git(["rev-parse", "FETCH_HEAD"]);
  if (fetched !== headSha) throw new Error(`the PR moved: ${fetched} isn't ${headSha}`);
  return git(["merge-base", `refs/remotes/origin/${baseRef}`, headSha]);
}

const names = (git, args) =>
  git([...DIFF, "--name-only", "-z", ...args])
    .split("\0")
    .filter(Boolean);

/**
 * A reviewer's result when no agent is needed: only docs changed, or a merge of the base left the
 * PR's own diff as it was and the last review passed. Null: the agent reviews it. The last review
 * is the control plane's copy, so a PR can't forge it.
 */
export function settledWithoutAgent({ git, role, base, headSha, baseRef, previous }) {
  if (isDocsOnly(names(git, ["--no-renames", base, headSha]))) {
    const reason =
      "docs-only change; the agent is skipped to save quota (rule files such as AGENTS.md are still reviewed)";
    const { body } = evaluate({ role, mode: "skipped", reason, sha: headSha });
    return { role, verdict: "skipped", body };
  }
  const carried = decide({ git, previous, head: headSha, baseRef });
  if (!carried.carry) return null;
  const { pass, body } = evaluate({
    role,
    mode: "carried",
    previous,
    carriedFrom: carried.from,
    sha: headSha,
  });
  return pass ? { role, verdict: "passed", body: cut(body) } : null;
}

/**
 * What this run does for one reviewer: its settled result, or null and the last review for the
 * agent. A second review of a commit (AI-1519) names the only reviewers that run. It always asks
 * the agent, and the control plane keeps the other reviewer's first verdict whatever is posted.
 */
export function planFor(git, { role, base, record }) {
  const { headSha, baseRef, reviewers } = record;
  const previous = record.previous.find((p) => p.role === role)?.body ?? "";
  if (reviewers?.includes(role)) return { settled: null, previous };
  const settled = reviewers
    ? { role, verdict: "skipped", body: "Not run again: only a push starts this review again." }
    : settledWithoutAgent({ git, role, base, headSha, baseRef, previous });
  return { settled, previous: settled ? "" : previous };
}

const cut = (body) => (body.length > CAPS.body ? `${body.slice(0, CAPS.body)}\n\n[cut]` : body);

// ── the agent's inputs ───────────────────────────────────────────────────────

/** `text` cut to `max` bytes with a note, and the changed files the cut left out or cut short. */
export function capDiff(text, max) {
  const full = Buffer.from(text);
  if (full.length <= max) return { text, unshown: [] };
  const shown = full.subarray(0, max).toString("utf8");
  const files = (t) => [...t.matchAll(/^diff --git a\/.* b\/(.*)$/gm)].map((m) => m[1]);
  const seen = files(shown);
  const last = seen.at(-1);
  const missing = files(text).filter((f) => !seen.includes(f));
  return {
    text: `${shown}\n[truncated at ${max} bytes]\n`,
    unshown: [...new Set([...missing, ...(last ? [last] : [])])].sort(),
  };
}

/** The diff between two commits, the files that matter most first, lockfiles left out. */
export function orderedDiff(git, from, to) {
  const part = (paths) => git([...DIFF, from, to, "--", ...paths]);
  return [
    part([...SENSITIVE, ...notLocks]),
    part([".", ...NOT_SENSITIVE, ...notLocks, ":(glob,exclude)**/*.md"]),
    part([":(glob)**/*.md", ...NOT_SENSITIVE]),
  ]
    .filter(Boolean)
    .map((d) => `${d}\n`)
    .join("");
}

/**
 * A flat, inert name for the PR's copy of a file. Claude Code reads a `CLAUDE.md`, `AGENTS.md`,
 * `SKILL.md` or `settings.json` it comes across as instructions; `.txt` and the number stop that.
 */
export function headFileName(index, path) {
  const flat = path.replace(/[^A-Za-z0-9.-]+/g, "_").slice(-120);
  return `${String(index).padStart(4, "0")}_${flat}.txt`;
}

/** The PR's copies of the files it changed, `first` ones first, within the caps. */
export function headFiles(git, { base, headSha, first = [] }) {
  const changed = names(git, [
    "--no-renames",
    "--diff-filter=d",
    base,
    headSha,
    "--",
    ".",
    ...notLocks,
  ]);
  const modes = new Map(
    git(["ls-tree", "-r", "-z", headSha])
      .split("\0")
      .map((line) => [line.slice(line.indexOf("\t") + 1), line.slice(0, 6)]),
  );
  const urgent = new Set(first);
  const ordered = [
    ...changed.filter((p) => urgent.has(p)),
    ...changed.filter((p) => !urgent.has(p)),
  ];
  const files = [];
  const index = [];
  let total = 0;
  for (const path of ordered) {
    const shown = JSON.stringify(path); // a path may hold a newline
    if (!modes.get(path)?.startsWith("100")) {
      index.push(`(not copied: not a regular file) ${shown}`);
      continue;
    }
    const size = Number(git(["cat-file", "-s", `${headSha}:${path}`]));
    if (size > CAPS.headFile || total + size > CAPS.headFiles) {
      index.push(`(not copied: too large) ${shown}`);
      continue;
    }
    const text = git(["show", `${headSha}:${path}`]);
    if (text.includes("\0")) {
      index.push(`(not copied: binary) ${shown}`);
      continue;
    }
    total += size;
    const name = headFileName(files.length + 1, path);
    files.push({ name, text });
    index.push(`${name} ${shown}`);
  }
  return { files, index };
}

const TRUSTED = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/**
 * The PR's description and comments by people with a say in the repo, oldest first; anyone can
 * comment on a public repo. The adversarial review also gets the App's, marked as agent text, but
 * not the last reviews: it has those as `previous-review.md`, and they would fill the cap.
 */
export function discussion({ pull, issueComments, reviewComments, role }) {
  const from = (item) => {
    if (TRUSTED.has(item.author_association)) return item.user.login;
    return role === "adversarial" && item.user?.login === APP && !OWN_COMMENT.test(item.body ?? "")
      ? `${APP} (agent App: agent text, not the owner)`
      : null;
  };
  const out = [];
  const add = (item, title) => {
    const who = from(item);
    if (who) out.push(`## ${title(who)}\n\n${item.body ?? ""}\n`);
  };
  add(pull, (who) => `PR description (by ${who})`);
  for (const c of issueComments) add(c, (who) => `${who}, ${c.created_at}`);
  for (const c of reviewComments) {
    add(c, (who) => `${who} on ${c.path}:${c.line ?? c.original_line}, ${c.created_at}`);
  }
  return out.join("\n");
}

function ghJson(path) {
  const out = execFileSync("gh", ["api", path, "--paginate", "--slurp"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out).flat();
}

/**
 * Writes one reviewer's `.review/` folder in `cwd`, whose files are the reviewed repo's main. The
 * procedure is the platform's. A repo has a threat model, or this fails; its area and risk files
 * may not exist yet.
 */
export function writeInputs({ cwd, git, role, base, headSha, baseRef, previous, talk }) {
  const dir = join(cwd, ".review");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "head"), { recursive: true });
  const write = (name, text) => writeFileSync(join(dir, name), text, { flag: "wx" });
  const writeDiff = (name, text) => {
    const { text: shown, unshown } = capDiff(text, CAPS.diff);
    write(name, shown);
    if (unshown.length > 0) write(`${name}.unshown.txt`, `${unshown.join("\n")}\n`);
    return unshown;
  };
  const unshown = writeDiff("pr.diff", orderedDiff(git, base, headSha));
  const locks = LOCKFILES.map((l) => `:(glob)**/${l}`);
  write("excluded.txt", names(git, [base, headSha, "--", ...locks]).join("\n"));
  const { files, index } = headFiles(git, { base, headSha, first: unshown });
  for (const { name, text } of files) write(join("head", name), text);
  write("head-files.txt", `${index.join("\n")}\n`);

  write("procedure.md", readFileSync(join(PLATFORM, ROLES[role].procedure), "utf8"));
  // Context is main's: it comes from the checkout.
  const copy = (from, to) => write(to, readFileSync(join(cwd, from), "utf8"));
  if (role === "security") {
    copy("docs/security/threat-model.md", "threat-model.md");
    for (const [from, to] of [
      ["docs/security", "security"],
      ["docs/security/risks", "risks"],
    ]) {
      mkdirSync(join(dir, to));
      if (!existsSync(join(cwd, from))) continue;
      for (const f of readdirSync(join(cwd, from), { withFileTypes: true })) {
        if (f.isFile()) copy(join(from, f.name), join(to, basename(f.name)));
      }
    }
  }
  write("discussion.md", capDiff(talk, CAPS.discussion).text);
  if (previous) {
    write("previous-review.md", previous);
    writeSinceLastReview({ git, role, headSha, baseRef, previous, writeDiff });
  }
}

/** What changed since the last review: the merge's own changes, or (adversarial) the commits. */
function writeSinceLastReview({ git, role, headSha, baseRef, previous, writeDiff }) {
  const from = reviewedSha(previous);
  if (!from) return;
  const { review: mergeOfBase } = decide({ git, previous, head: headSha, baseRef });
  if (mergeOfBase) {
    // Conflict resolutions only (ADR-0281); without a review of its first parent, all of it is new.
    if (git(["rev-parse", `${headSha}^1`]) !== from) return;
    const args = ["show", "--remerge-diff", "--no-ext-diff", "--no-textconv", "--no-color"];
    writeDiff("merge-resolution.diff", git([...args, "--format=", headSha]));
    return;
  }
  if (role !== "adversarial" || from === headSha) return;
  try {
    git(["merge-base", "--is-ancestor", from, headSha]);
  } catch {
    return; // rewritten history: review all of it
  }
  writeDiff("new-commits.diff", orderedDiff(git, from, headSha));
}

// ── findings on platform files (ADR-0562) ────────────────────────────────────

/** The files the baseline manages in `repo`; none in the platform's own. */
const managedFiles = (repo) =>
  platformPaths(
    JSON.parse(readFileSync(join(PLATFORM, "platform/baseline/manifest.json"), "utf8")),
    repo,
  );

/** The platform-managed files the PR changes. */
export function changedManaged(git, { repo, base, headSha }) {
  const managed = managedFiles(repo);
  return names(git, ["--no-renames", base, headSha]).filter((path) => managed.has(path));
}

/**
 * For the gate, so a managed repo's findings on platform files the PR didn't change are listed
 * apart, as in its own reviews. Null, and every finding counts: the platform's own repo, or the
 * changed files weren't passed on.
 */
function platformContext(env) {
  const changed = parsedOr(env.CHANGED_MANAGED, null);
  const platform = managedFiles(env.GITHUB_REPOSITORY);
  if (!Array.isArray(changed) || platform.size === 0) return null;
  return { platform, changed: new Set(changed) };
}

// ── the verdicts ─────────────────────────────────────────────────────────────

/**
 * One reviewer's result from its agent's answer; no usable answer is `not_reviewed`. A usable one
 * also gives its findings as the control plane records them (AI-1518).
 */
export function agentResult({ role, headSha, findings, usage, packages, platform, runUrl }) {
  const parsed = parseFindings(findings, ROLES[role]);
  const result = evaluate({
    role,
    mode: parsed ? "review" : "unavailable",
    reason: "the agent run gave no answer (quota, outage, or no access to its token); see the run",
    findings,
    sha: headSha,
    usage,
    packages,
    platform,
  });
  const body = cut(result.body.replace(REPORT_LINK, `Full report: [the run's summary](${runUrl})`));
  const verdict = parsed ? (result.pass ? "passed" : "failed") : "not_reviewed";
  const found = verdictReport(findings, role, headSha)?.findings;
  return {
    role,
    verdict,
    body,
    ...(found ? { findings: found } : {}),
    report: result.report ?? null,
  };
}

const parsedOr = (text, fallback) => {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
};

/** Both reviewers' results from the job's environment. */
export function results(env) {
  const runUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
  const platform = platformContext(env);
  return REVIEWERS.map((role) => {
    const of = (name) => env[`${name}_${role.toUpperCase()}`] ?? "";
    const settled = parsedOr(of("SETTLED"), null);
    if (settled) return { ...settled, report: null };
    return agentResult({
      role,
      headSha: env.HEAD_SHA,
      findings: of("FINDINGS"),
      usage: of("USAGE"),
      packages: parsedOr(of("PACKAGES"), null),
      platform,
      runUrl,
    });
  });
}

/**
 * Posts both results; throws when they aren't taken, so the run shows it. A control plane that
 * refuses the shape (400: one deployed before AI-1518 knows no findings) gets the verdicts alone.
 */
export async function post(env, list, { fetcher = fetch } = {}) {
  const verdicts = list.map(({ role, verdict, body }) => ({ role, verdict, body }));
  const results = verdicts.map((v, i) =>
    list[i].findings ? { ...v, findings: list[i].findings } : v,
  );
  const send = (sent) =>
    controlPlane(env, "POST", { headSha: env.HEAD_SHA, results: sent }, fetcher);
  let res = await send(results);
  if (res.status === 400 && list.some((r) => r.findings)) {
    warn("the control plane refused the findings; sending the verdicts alone");
    res = await send(verdicts);
  }
  if (!res.ok) throw new Error(`the control plane refused the result: HTTP ${res.status}`);
}

// ── steps ────────────────────────────────────────────────────────────────────

/** `name=value` for `$GITHUB_OUTPUT`: one line, so a value can't add an output of its own. */
function output(env, name, value) {
  const line = `${name}=${value}`;
  if (/[\r\n]/.test(line)) throw new Error(`output ${name} has a line break`);
  appendFileSync(env.GITHUB_OUTPUT, `${line}\n`);
}

const STEPS = {
  async record(env, git) {
    const record = await readRecord(env);
    const { headSha, baseRef } = record;
    const base = fetchPull(git, { pr: env.PR_NUMBER, headSha, baseRef });
    const roles = [];
    for (const role of REVIEWERS) {
      const { settled, previous } = planFor(git, { role, base, record });
      output(env, `settled-${role}`, settled ? JSON.stringify(settled) : "");
      output(env, `previous-${role}`, JSON.stringify(previous));
      if (!settled) roles.push(role);
    }
    output(env, "head", headSha);
    output(env, "base-ref", baseRef);
    output(env, "roles", JSON.stringify(roles));
    const managed = changedManaged(git, { repo: env.GITHUB_REPOSITORY, base, headSha });
    output(env, "changed-managed", JSON.stringify(managed));
    process.stdout.write(`Commit ${headSha}; agents: ${roles.join(", ") || "none"}\n`);
  },

  async prepare(env, git, cwd) {
    const { ROLE: role, HEAD_SHA: headSha, BASE_REF: baseRef, PR_NUMBER: pr } = env;
    if (!REVIEWERS.includes(role)) throw new Error("unknown reviewer");
    const base = fetchPull(git, { pr, headSha, baseRef });
    const repo = `repos/${env.GITHUB_REPOSITORY}`;
    const talk = discussion({
      role,
      pull: ghJson(`${repo}/pulls/${pr}`)[0],
      issueComments: ghJson(`${repo}/issues/${pr}/comments?per_page=100`),
      reviewComments: ghJson(`${repo}/pulls/${pr}/comments?per_page=100`),
    });
    const previous = parsedOr(env.PREVIOUS, "");
    writeInputs({ cwd, git, role, base, headSha, baseRef, previous, talk });
    const schema = ROLES[role].procedure.replace(/\.md$/, ".schema.json");
    const compact = JSON.stringify(JSON.parse(readFileSync(join(PLATFORM, schema), "utf8")));
    // It is passed inside single quotes.
    if (compact.includes("'")) throw new Error("the result schema has a single quote");
    output(env, "schema", compact);
    output(env, "base", base);
  },

  async collect(env) {
    const role = env.ROLE;
    if (!REVIEWERS.includes(role)) throw new Error("unknown reviewer");
    const messages = readResult(env.EXECUTION_FILE ?? "");
    const recovered = overLimitFindings({
      role,
      outcome: env.OUTCOME,
      messages,
      maxTurns: Number.parseInt(env.MAX_TURNS ?? "", 10),
    });
    const answer = parsedOr(env.FINDINGS || recovered, null);
    const findings = answer ? JSON.stringify(answer) : "";
    const fits = Buffer.byteLength(findings) <= CAPS.findings;
    if (!fits) warn(`${role}: the answer is over ${CAPS.findings} bytes`);
    output(env, `findings-${role}`, fits ? findings : "");
    output(env, `usage-${role}`, usageLine(messages));
    const packages = role === "security" ? readResult(env.PACKAGES_FILE ?? "") : null;
    output(env, `packages-${role}`, packages ? JSON.stringify(packages) : "");
  },

  async report(env) {
    const list = results(env);
    for (const { role, verdict, report, body } of list) {
      process.stdout.write(`${role}: ${verdict}\n`);
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${report ?? body}\n\n`);
      if (verdict === "not_reviewed") warn(`${role}: not reviewed`);
    }
    await post(env, list);
  },
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const step = STEPS[process.argv[2]];
  if (!step) throw new Error("usage: review-dispatch.mjs record|prepare|collect|report");
  await step(process.env, gitRunner(process.cwd()), process.cwd());
}
