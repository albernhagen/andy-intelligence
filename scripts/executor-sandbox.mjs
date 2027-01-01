#!/usr/bin/env node
// Executor sandbox checks (ADR-0071), run by the build run's `agent` job from the platform
// checkout, never the project's.
//
// Usage: executor-sandbox.mjs verify-check | check-git
//   verify-check (before the agent): env EXECUTION_FILE (the check run's SDK message log),
//     COMMAND (the exact command the check had to run), MARKER (the facts file it writes),
//     NONCE (given to the command only through its environment). Passes only if the log shows
//     that command, unchanged, run once through Bash without error and no other tool, and the
//     facts show the nonce, a PID 1 that isn't the runner's, and no credential
//     variable. Deletes the marker either way.
//   check-git (after the agent): env PRISTINE (the copy of .git taken before the agent), LIVE
//     (the checkout's .git). Prints the sensitive .git paths that differ, one per line, a
//     changed directory with the names of its changed entries.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FAILED_FILES_LINE, failedTestFiles } from "./executor-failed-files.mjs";
import { PROBLEM_FILE, readMessages } from "./executor-report.mjs";

/** Content blocks of the SDK messages with the given role (`assistant` or `user`). */
function blocks(messages, role) {
  return messages
    .filter((m) => m && typeof m === "object" && m.type === role)
    .flatMap((m) => (Array.isArray(m.message?.content) ? m.message.content : []))
    .filter((b) => b && typeof b === "object");
}

/** Why the check run didn't prove the sandbox; null when it did. */
export function checkRunProblem(messages, command) {
  if (!Array.isArray(messages))
    return "no execution log (the check step never ran Claude Code to the end, e.g. a model or login error before the Bash call)";
  const uses = blocks(messages, "assistant").filter((b) => b.type === "tool_use");
  const other = uses.find((u) => u.name !== "Bash");
  if (other) return `the check used ${String(other.name)}, not only Bash`;
  if (uses.length === 0) return noCallProblem(messages);
  if (uses.length !== 1) return `the check made ${uses.length} Bash calls, not 1`;
  const [use] = uses;
  // Whitespace at the ends and runs of blanks don't change what the shell runs.
  const norm = (c) =>
    String(c ?? "")
      .trim()
      .replace(/[ \t]+/g, " ");
  const ran = norm(use.input?.command);
  if (ran !== norm(command)) {
    // AI-1355: what ran (its start, on one line) names the slip in the task's reason.
    const shown = ran.length > 120 ? `${ran.slice(0, 119)}…` : ran;
    return `the check ran a different command: ${JSON.stringify(shown)}`;
  }
  const result = blocks(messages, "user").find(
    (b) => b.type === "tool_result" && b.tool_use_id === use.id,
  );
  if (!result) return "the Bash call has no result";
  if (result.is_error === true) {
    const detail = errorText(result.content);
    // AI-1406: the checks script exits 1 when a check fails, so Claude Code marks the call an
    // error. Output with the changed-checks summary means the checks ran and failed: the PR's
    // fault, not a platform stop (ADR-0674). A file the sandbox wouldn't let a tool read stays
    // the platform's.
    const text = toolText(result.content).replace(ANSI, "");
    const blocked = sandboxBlocked(text);
    if (blocked) return `the sandbox blocked a file the checks read (${blocked}): ${detail}`;
    if (/^=== (changed-checks:|FAIL )/m.test(text) && !SANDBOX_READ_DENIED.test(text))
      return `the checks didn't all pass: ${withFailedFiles(text, result.content)}`;
    return detail
      ? `the Bash call failed in the sandbox: ${detail}`
      : "the Bash call failed in the sandbox";
  }
  return null;
}

/**
 * AI-1407: the check model made no Bash call at all (it answered in text, or the run ended
 * early). That is the check model's slip, not the ticket's: the reason quotes what it said or how
 * the run ended, and says nothing in the ticket needs to change.
 */
function noCallProblem(messages) {
  const said = errorText(
    blocks(messages, "assistant")
      .filter((b) => b.type === "text" && typeof b.text === "string")
      .map((b) => ({ text: b.text })),
  );
  const ended = messages.find(
    (m) => m && typeof m === "object" && m.type === "result" && m.is_error === true,
  );
  const endText = ended ? `the run ended with ${String(ended.subtype ?? "an error")}` : "";
  const sayText = said ? `the model replied: ${JSON.stringify(said)}` : "";
  const detail =
    endText && sayText
      ? `${endText} after ${sayText}`
      : endText || sayText || "the model gave no reply";
  return `the check made 0 Bash calls, not 1 (${detail}); not caused by the ticket, nothing in it needs to change`;
}

/**
 * A tool's own error line for a file the sandbox wouldn't let it read: Node's
 * `EACCES: permission denied, open '<path>'` (prettier prints it after `[error]`). Only that line
 * shape, so a failing test that mentions "permission denied" stays the PR's (AI-1406).
 */
const SANDBOX_READ_DENIED =
  /^\s*(?:\[error\]\s*)?(?:Error:\s*)?EACCES: permission denied, (?:open|scandir|stat|lstat|access|opendir) /m;

/** ANSI colour codes: a coloured `[error]` hid prettier's EACCES line from the pattern above. */
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");

/**
 * AI-1418: the file the sandbox blocked, when changed-checks' summary (the end of its output, so
 * never cut) has a `=== sandbox blocked: <step> (<path>)` line for every step that failed; null
 * when any step failed for another reason, which keeps the stop the PR's.
 */
export function sandboxBlocked(text) {
  const at = text.lastIndexOf("\n=== changed-checks: ");
  if (at < 0) return null;
  const summary = text.slice(at);
  const failed = [...summary.matchAll(/^FAIL (.+)$/gm)].map((m) => m[1].trim());
  const blocked = new Map(
    [...summary.matchAll(/^=== sandbox blocked: (.+) \(([^()\n]+)\)$/gm)].map((m) => [
      m[1].trim(),
      m[2],
    ]),
  );
  if (failed.length === 0 || !failed.every((f) => blocked.has(f))) return null;
  return [...new Set(failed.map((f) => blocked.get(f)))].join(", ");
}

/** A tool result's text, its blocks joined by newlines. */
function toolText(content) {
  if (typeof content === "string") return content;
  return Array.isArray(content)
    ? content.map((c) => (typeof c?.text === "string" ? c.text : "")).join("\n")
    : "";
}

/**
 * A tool result's text on one line, at most 400 characters (the sandbox's own error, or the
 * checks' output). AI-1404: a long one keeps its first 100 characters and its last 297, because
 * a sandbox error comes first but a failing check, and the `=== changed-checks` summary that
 * names it, come last.
 */
function errorText(content, max = 400) {
  const line = toolText(content).replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, 100)} … ${line.slice(103 - max)}` : line;
}

/** Characters of the failed checks' detail: the workflow keeps 600 of the whole problem. */
const DETAIL_MAX = 560;
/** Characters of it the failing test files may take. */
const FAILED_FILES_CHARS = 300;

/**
 * AI-1529: the failed checks' output shortened, after the test files it names as failed. The
 * control plane matches those with what main changes later (ADR-0765), and shortening cuts them.
 * They come from the changed-checks summary, or from the output when a project has its own checks.
 */
function withFailedFiles(text, content) {
  const at = text.lastIndexOf(`\n${FAILED_FILES_LINE}`);
  const named =
    at < 0
      ? failedTestFiles(text)
      : text
          .slice(at + 1 + FAILED_FILES_LINE.length)
          .split("\n", 1)[0]
          .split(", ")
          // A PR's own checks can print that line, so only test file names are kept of it.
          .flatMap((file) => failedTestFiles(`FAIL ${file}`));
  let files = "";
  for (const file of named) {
    const next = files ? `${files}, ${file}` : file;
    if (next.length <= FAILED_FILES_CHARS) files = next;
  }
  if (!files) return errorText(content);
  const lead = `failed test files: ${files}. Output: `;
  // The summary's own list would take the end of the output, where the failing check is named.
  const output = text
    .split("\n")
    .filter((line) => !line.startsWith(FAILED_FILES_LINE))
    .join("\n");
  return lead + errorText(output, Math.min(400, DETAIL_MAX - lead.length));
}

/** Variables that must not reach a sandboxed command (the profile's credential denies). */
export const CREDENTIAL_VARS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
];

/**
 * Why the facts the check command wrote don't show a sandbox; null when they do. The file has
 * `nonce=` and `pid1=` lines and one `env=<NAME>` line per variable. The nonce reaches the
 * command only through its environment (never the prompt), so the model can't write it.
 */
export function factsProblem(text, { nonce, hostPid1 }) {
  if (typeof text !== "string") return "the command wrote no facts file";
  const lines = text.split("\n");
  const value = (key) => lines.find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1);
  if (!nonce || value("nonce") !== nonce) return "the nonce is missing or wrong";
  const pid1 = value("pid1");
  if (!pid1) return "PID 1 is missing";
  if (pid1.trim() === String(hostPid1).trim())
    return "PID 1 is the runner's own (no PID namespace)";
  const names = new Set(lines.filter((l) => l.startsWith("env=")).map((l) => l.slice(4)));
  if (names.size === 0) return "no environment names";
  const leaked = CREDENTIAL_VARS.filter((n) => names.has(n));
  if (leaked.length > 0) return `credential variables reached the sandbox: ${leaked.join(", ")}`;
  return null;
}

/**
 * Opens `path` once without following a symlink (or blocking on a FIFO) and reads it through
 * that descriptor, so a swap between a check and the read can't redirect it. Returns
 * `{ stat, data }` (data only for a regular file) or `{ code }` (e.g. ENOENT, ELOOP: a symlink).
 */
function readNoFollow(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    return { code: err.code ?? "EIO" };
  }
  try {
    const stat = fstatSync(fd);
    return { stat, data: stat.isFile() ? readFileSync(fd) : null };
  } finally {
    closeSync(fd);
  }
}

/** verify-check: null when the sandbox check passed, else the reason. Deletes the marker. */
export function verifyCheck({ messages, command, marker, nonce, hostPid1 }) {
  const read = readNoFollow(marker);
  const written = read.data ? read.data.toString("utf8") : null;
  rmSync(marker, { force: true });
  return checkRunProblem(messages, command) ?? factsProblem(written, { nonce, hostPid1 });
}

/**
 * verify-checks (sync runs, AI-72): null when the executor's own run of the project's checks
 * passed, else the reason. The log must show exactly that command as the one Bash call, without
 * error, and the marker (written only after every check succeeded) must hold this step's nonce,
 * which the agent never saw. Reads the marker without following a symlink, then deletes it.
 */
export function verifyChecks({ messages, command, marker, nonce }) {
  const read = readNoFollow(marker);
  const written = read.data ? read.data.toString("utf8") : null;
  rmSync(marker, { force: true });
  const ran = checkRunProblem(messages, command);
  if (ran) return ran;
  if (!nonce || written?.trim() !== `nonce=${nonce}`) {
    return "the checks didn't all pass (no success marker with this run's nonce)";
  }
  return null;
}

/**
 * `.git` paths whose change could make git run code or read another repository's config:
 * config and hooks (the sandbox also protects them), commondir/gitdir (switch to another
 * repository's config), config.worktree, info (attributes), alternates, modules and worktrees.
 * Refs, objects, the index and logs are data and may change.
 */
export const GIT_SENSITIVE = [
  "config",
  "config.worktree",
  "commondir",
  "gitdir",
  "hooks",
  "info",
  "modules",
  "worktrees",
  "objects/info/alternates",
  "objects/info/http-alternates",
];

/**
 * The empty directory Claude Code's sandbox (2.1.329 on, AI-437) creates in each write-denied
 * directory to pin it against replacement. Empty, it can't steer git, so fingerprints skip it.
 */
export const SANDBOX_NOREPLACE = ".claude-sandbox-noreplace";

/** True when `path` is the sandbox's empty pin directory (a real directory, not a symlink). */
function isNoReplacePin(path) {
  const r = readNoFollow(path);
  if (r.code || !r.stat.isDirectory()) return false;
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** A directory's entry names, sorted, without the sandbox's empty pin directory. */
function childNames(path) {
  return readdirSync(path)
    .sort()
    .filter((n) => !(n === SANDBOX_NOREPLACE && isNoReplacePin(join(path, n))));
}

/** A fingerprint of a path (never followed if it is a symlink): "" when absent. */
export function fingerprint(path) {
  const r = readNoFollow(path);
  if (r.code === "ENOENT") return "";
  if (r.code === "ELOOP") {
    try {
      return `link:${readlinkSync(path)}`;
    } catch {
      return "link:?";
    }
  }
  if (r.code) return `unreadable:${r.code}`;
  if (r.stat.isFile()) {
    return `file:${r.stat.mode & 0o777}:${createHash("sha256").update(r.data).digest("hex")}`;
  }
  if (r.stat.isDirectory()) {
    const names = childNames(path);
    return `dir:[${names.map((n) => `${n}=${fingerprint(join(path, n))}`).join(",")}]`;
  }
  return "other";
}

/**
 * What claude-code-action (pinned c84e279, v1.0.284) writes to `.git` itself, outside the
 * sandbox, before Claude starts (AI-47, AI-437; src/github/operations/git-config.ts):
 * `git config user.name`/`user.email`; then, because the executor sets `allowed_bots`, a
 * credential helper (`credential.https://github.com.helper` = `!'<runner _actions>/anthropics/claude-code-action/<sha>/.git-credential-gh-token'`)
 * and `git remote set-url origin https://x-access-token@…` (no token); without `allowed_bots`,
 * `https://x-access-token:<token>@…` instead. It also adds a `/.claude-pr/` line to
 * `info/exclude` (restore-config.ts). check-git ignores the user entries, that exact helper
 * entry, and the remote URL in either of the action's forms of the same URL; `info/exclude`
 * isn't compared at all (see entries()).
 */
const ACTION_CONFIG_KEYS = new Set(["user.name", "user.email"]);

/**
 * The action's helper entry: its key, and the one value it may have, naming the script in the
 * action's own checkout under the runner's `_actions` directory (`actionsDir`, outside the
 * checkout and read-only in the sandbox). With no `actionsDir`, no helper is the action's.
 */
const ACTION_HELPER_KEY = "credential.https://github.com.helper";
const ACTION_HELPER_VALUE = /^!'(\/[^'\n]*)\/[0-9a-f]{40}\/\.git-credential-gh-token'$/;
function isActionHelper(value, actionsDir) {
  if (!actionsDir) return false;
  const m = ACTION_HELPER_VALUE.exec(value);
  return m !== null && m[1] === join(actionsDir, "anthropics", "claude-code-action");
}

/** The runner's `_actions` directory, beside the workspace's parent (`$RUNNER_WORKSPACE/..`). */
export function runnerActionsDir(env = process.env) {
  return env.RUNNER_WORKSPACE ? join(dirname(env.RUNNER_WORKSPACE), "_actions") : null;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/**
 * `.git/config` as git parses it (from the bytes read once, includes not followed), without the
 * action's user entries and with the action's token userinfo stripped from the remote URL; any
 * other key or value, or an unparseable file, changes it.
 */
export function configFingerprint(path, actionsDir = null) {
  const r = readNoFollow(path);
  if (r.code || !r.stat.isFile()) return fingerprint(path);
  let entries;
  try {
    entries = execFileSync("git", ["config", "--file", "-", "--list", "--null", "--no-includes"], {
      input: r.data,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
  } catch {
    return `config-unparseable:${sha256(r.data)}`;
  }
  const kept = entries
    .split("\0")
    .filter((e) => e !== "")
    .filter((e) => !ACTION_CONFIG_KEYS.has(e.split("\n")[0]))
    .filter((e) => {
      const [key, ...rest] = e.split("\n");
      return !(key === ACTION_HELPER_KEY && isActionHelper(rest.join("\n"), actionsDir));
    })
    .map((e) => {
      const [key, ...rest] = e.split("\n");
      if (key !== "remote.origin.url") return e;
      // The action's URL is the checkout's with `x-access-token` (and its token, without the
      // helper) as userinfo and `.git` appended; only
      // that form compares equal to the pristine URL (another host, repo or scheme doesn't).
      const url = rest
        .join("\n")
        .replace(/^https:\/\/x-access-token(:[^@/]*)?@/, "https://")
        .replace(/\.git$/, "");
      return `${key}\n${url}`;
    });
  return `config:${r.stat.mode & 0o777}:${sha256(kept.join("\0"))}`;
}

/**
 * The entries of a directory under `.git`, each with its fingerprint (a Map, sorted by name), or
 * null when `path` isn't a directory. In `info/`, a regular (or absent) `exclude` is left out: it
 * only lists ignored paths, can't make git run code or read another config, and the collect step
 * reads the pre-agent `.git`, so it can't hide or add a file (AI-48; the action writes it too).
 */
function entries(path, sensitive) {
  const r = readNoFollow(path);
  if (r.code || !r.stat.isDirectory()) return null;
  const out = new Map();
  for (const n of childNames(path)) {
    const child = join(path, n);
    if (sensitive === "info" && n === "exclude") {
      const f = readNoFollow(child);
      if (f.code === "ENOENT" || (!f.code && f.stat.isFile())) continue;
    }
    out.set(n, fingerprint(child));
  }
  return out;
}

/** `.git/info` like {@link fingerprint}, without its `exclude` file. */
export function infoFingerprint(path) {
  const e = entries(path, "info");
  if (!e) return fingerprint(path);
  return `dir:[${[...e].map(([n, fp]) => `${n}=${fp}`).join(",")}]`;
}

const FINGERPRINTS = { config: configFingerprint, info: infoFingerprint };

/** The fingerprint of an empty regular file, whatever its mode. */
const EMPTY_FILE = new RegExp(`^file:\\d+:${createHash("sha256").update("").digest("hex")}$`);

/** check-git: the sensitive paths that differ between the pristine and the live `.git`. */
export function gitTampering({ pristine, live, actionsDir = null }) {
  let top;
  try {
    top = lstatSync(live);
  } catch {
    return [".git"];
  }
  if (!top.isDirectory()) return [".git"];
  return GIT_SENSITIVE.filter((p) => {
    const fp = FINGERPRINTS[p] ?? fingerprint;
    const before = fp(join(pristine, p), actionsDir);
    const after = fp(join(live, p), actionsDir);
    // The sandbox binds an empty file over a write-denied path that doesn't exist (AI-437,
    // e.g. objects/info/alternates). Empty, none of these paths can steer git.
    if (before === "" && EMPTY_FILE.test(after)) return false;
    return before !== after;
  });
}

/**
 * {@link gitTampering} for the log: a changed directory names its added, removed or changed
 * entries, e.g. `info (attributes)`. Names only, never contents.
 */
export function describeTampering({ pristine, live, actionsDir = null }) {
  return gitTampering({ pristine, live, actionsDir }).map((p) => {
    const before = entries(join(pristine, p), p);
    const after = entries(join(live, p), p);
    if (!before || !after) return p;
    const names = [...new Set([...before.keys(), ...after.keys()])].sort();
    const changed = names.filter((n) => before.get(n) !== after.get(n));
    return changed.length > 0 ? `${p} (${changed.join(", ")})` : p;
  });
}

function main() {
  const [command] = process.argv.slice(2);
  const env = process.env;
  if (command === "verify-check") {
    const problem = verifyCheck({
      messages: readMessages(env.EXECUTION_FILE),
      command: env.COMMAND,
      marker: env.MARKER,
      nonce: env.NONCE,
      hostPid1: readFileSync("/proc/1/cmdline", "utf8").replaceAll("\0", " "),
    });
    if (problem) {
      process.stdout.write(`Sandbox check failed: ${problem}.\n`);
      // The report step reads this, so the ticket gets the cause, not only "check failed".
      if (env.RUNNER_TEMP) writeFileSync(join(env.RUNNER_TEMP, PROBLEM_FILE), `${problem}\n`);
      process.exitCode = 1;
    }
  } else if (command === "verify-checks") {
    const problem = verifyChecks({
      messages: readMessages(env.EXECUTION_FILE),
      command: env.COMMAND,
      marker: env.MARKER,
      nonce: env.NONCE,
    });
    if (problem) {
      process.stdout.write(`${problem}\n`);
      process.exitCode = 1;
    }
  } else if (command === "check-git") {
    for (const p of describeTampering({
      pristine: env.PRISTINE,
      live: env.LIVE,
      actionsDir: runnerActionsDir(env),
    })) {
      process.stdout.write(`${p}\n`);
    }
  } else {
    throw new Error("usage: executor-sandbox.mjs verify-check | verify-checks | check-git");
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main();
}
