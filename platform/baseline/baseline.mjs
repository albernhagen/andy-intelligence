#!/usr/bin/env node
// Project baseline CLI (ADR-0031, ADR-0038). Runs on Andy's machine with his `gh` login (admin);
// never in CI except `check --only labels,ruleset` in the system security review.
// Runbook: docs/runbooks/onboard-a-repo.md. Needs no andy-intelligence checkout (AI-409):
//
//   npx -y github:albernhagen/andy-intelligence#v1.5.0 <command> ...
//
// It reads the baseline files at the ref through the GitHub API. <owner/repo> defaults to the
// current folder's `origin`; --ref defaults to the CLI's pinned tag (`BASELINE_CLI`).
//
//   baseline.mjs onboard [owner/repo] [--ref <tag|branch|sha>]   end to end (AI-410): `token`,
//                        files, then (an existing repo) the PR's URL, its checks,
//                        one merge prompt; then apply and check. Run again to resume.
//   baseline.mjs files   [owner/repo] [--ref <tag|branch|sha>]   write baseline files (push or PR)
//                        [--deploy-kind none|cloud-run] the project's `deployKind` (ADR-0114):
//                        `cloud-run` adds deploy.yml and release.yml. Default: what the repo's
//                        .andy/baseline.json records, else `none` (also for onboard and finish)
//                        [--environments prod-only|dev-and-prod] for `cloud-run`: which
//                        template Terraform root to seed in infra/ (AI-109). Default prod-only
//   baseline.mjs apply   [owner/repo] [--dry-run]              GitHub config
//   baseline.mjs check   [owner/repo] [--only a,b]             drift report; exit 1 on drift,
//                        3 when it skipped a section and found none
//                        apply and check skip rulesets and files on a repo whose
//                        .andy/baseline.json records deviations (AI-603): the web applies those
//   baseline.mjs token   [owner/repo]                          CLAUDE_CODE_OAUTH_TOKEN: repo secret and
//                        the `agent` environment (main only) with its own copy
//   baseline.mjs finish  [owner/repo] --ref <sha> --branch <baseline/x>
//                        add the workflows and agent settings the App's baseline PR left out
//                        (AI-113) to that PR's branch; only missing ones, never overwrites
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  ftruncateSync,
  openSync,
  writeSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applySections, checkSections, configFor, parseConfig, SECTIONS } from "./github.mjs";
import {
  BASELINE_CLI,
  baselineRecord,
  checkDeployKind,
  checkEnvironments,
  fileDrift,
  forRepo,
  mergeLines,
  recordedDeployKind,
  renderFiles,
  seedsToWrite,
} from "./files.mjs";
import { baselinePrSections, baselineReleaseNote, heldToAdd } from "./plan.mjs";
import { fitPrettier } from "./prettier.mjs";
import {
  createPr,
  ensureAgentEnvironment,
  ensureReviewerToken,
  landPr,
  onboardExit,
  openPr,
  realIo,
  tokenSource,
  repoReadiness,
  TOKEN_SECRET,
} from "./onboard.mjs";
import { cleanGitEnv } from "../../scripts/git-env.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ALL = [...SECTIONS.map((s) => s.name), "files"];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0 && !opts.allowFail) {
    // With stdio "inherit" the output is already on screen and these are null.
    const output = `${r.stderr ?? ""}${r.stdout ?? ""}`;
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.status})${output ? `:\n${output}` : ""}`);
  }
  return r;
}

export { configFor };

/** `gh api` with the status code: { status, data }. Never throws on HTTP errors. */
export function ghApi(method, apiPath, body) {
  const args = ["api", "-X", method, "-i", "-H", "X-GitHub-Api-Version: 2022-11-28", apiPath];
  if (body !== undefined) args.push("--input", "-");
  const r = run("gh", args, {
    allowFail: true,
    input: body === undefined ? undefined : JSON.stringify(body),
  });
  return parseGhResponse(r.stdout, r.stderr);
}

/** Splits `gh api -i` output into status and parsed JSON body. */
export function parseGhResponse(stdout, stderr = "") {
  const m = /^HTTP\/[\d.]+ (\d{3})/.exec(stdout);
  if (!m) throw new Error(`gh api: no HTTP status in output:\n${stderr}${stdout}`);
  const split = stdout.search(/\r?\n\r?\n/);
  const raw = split === -1 ? "" : stdout.slice(split).trim();
  let data = null;
  if (raw !== "") {
    try {
      data = JSON.parse(raw);
    } catch {
      data = raw;
    }
  }
  return { status: Number(m[1]), data };
}

export function loadConfig(dir = path.join(HERE, "github")) {
  return parseConfig((f) => readFileSync(path.join(dir, f), "utf8"));
}

const manifest = () => JSON.parse(readFileSync(path.join(HERE, "manifest.json"), "utf8"));

const MANIFEST_PATH = "platform/baseline/manifest.json";
const SOURCE = manifest().source;

/** How Andy runs this CLI anywhere, pinned to a tag, for the commands it prints (AI-409). */
export const CLI = BASELINE_CLI;

/** A file of the baseline source at `sha`, through the GitHub API; null when it isn't there. */
export function readSource(file, sha, api = ghApi) {
  const res = api("GET", `repos/${SOURCE}/contents/${encodePath(file)}?ref=${sha}`);
  if (res.status === 404) return null;
  if (res.status !== 200 || typeof res.data?.content !== "string")
    throw new Error(`read ${SOURCE}/${file} at ${sha.slice(0, 7)}: HTTP ${res.status}`);
  return Buffer.from(res.data.content, "base64").toString("utf8");
}

const encodePath = (file) => file.split("/").map(encodeURIComponent).join("/");

/** Reader for `renderFiles`: a file the manifest names must exist at the commit. */
export const readAt =
  (sha, api = ghApi) =>
  (from) => {
    const text = readSource(from, sha, api);
    if (text === null) throw new Error(`${from} isn't in ${SOURCE} at ${sha.slice(0, 7)}`);
    return text;
  };

/**
 * The manifest at the pinned commit, so the file list matches the files that exist there: an
 * older tag predates files the current manifest names (AI-408). The current one (shipped with
 * this CLI) only when the commit has none; any other read failure throws.
 */
export function manifestAt(sha, read = readSource, current = manifest) {
  const text = read(MANIFEST_PATH, sha);
  return text === null ? current() : JSON.parse(text);
}

/** Resolves a tag, branch (`origin/` optional) or SHA to a commit SHA on GitHub (pins must resolve). */
export function resolveRef(ref, api = ghApi) {
  const name = ref.replace(/^origin\//, "");
  const res = api("GET", `repos/${SOURCE}/commits/${encodeURIComponent(name)}`);
  if (res.status !== 200 || !/^[0-9a-f]{40}$/.test(res.data?.sha ?? ""))
    throw new Error(
      `${ref} isn't a commit on GitHub ${SOURCE} (HTTP ${res.status}); push it first`,
    );
  return res.data.sha;
}

/** The release tag in a pinned CLI command (`…#vX.Y.Z`), or null. */
export function cliTag(cli = BASELINE_CLI) {
  return /#(v\d+\.\d+\.\d+)$/.exec(cli)?.[1] ?? null;
}

/**
 * --ref's default: the tag the printed commands pin the CLI to, so the code that runs and the
 * files it writes share one trust anchor; never "whatever tag is newest" (security review, R-AI-409).
 */
export function defaultRef(cli = BASELINE_CLI) {
  const tag = cliTag(cli);
  if (!tag) throw new Error(`${cli} pins no vX.Y.Z tag; pass --ref`);
  console.log(`--ref not given: using the CLI's baseline tag, ${tag}`);
  return tag;
}

/** `owner/repo` from a GitHub remote URL (https or ssh), or null. */
export function repoOfRemote(url) {
  const m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(url.trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

/** <owner/repo>'s default: the current folder's `origin` remote. */
function defaultRepo() {
  const res = run("git", ["remote", "get-url", "origin"], { allowFail: true, env: cleanGitEnv() });
  const repo = res.status === 0 ? repoOfRemote(res.stdout) : null;
  if (!repo) throw new Error("no owner/repo given, and this folder has no GitHub `origin`");
  console.log(`owner/repo not given: using this folder's origin, ${repo}`);
  return repo;
}

/** Git identity for the baseline commit: the user's (here, else global), not the clone's. */
function gitIdentity() {
  const value = (key) =>
    run("git", ["config", key], { allowFail: true, env: cleanGitEnv() }).stdout.trim();
  return { "user.name": value("user.name"), "user.email": value("user.email") };
}

function readRemote(repo, file) {
  const res = ghApi("GET", `repos/${repo}/contents/${file}`);
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`read ${repo}/${file}: HTTP ${res.status}`);
  return Buffer.from(res.data.content, "base64").toString("utf8");
}

/**
 * The deploy kind to render: the flag, else what the clone's `.andy/baseline.json` records, else
 * `none`. Andy's `gh` login can't read the control plane's project setting, so the flag carries it
 * (the App's baseline PR report prints it); the record keeps it for later runs and `check`.
 */
export function deployKindFor(flag, recordText) {
  if (flag) return checkDeployKind(flag);
  if (recordText === null || recordText === undefined) return "none";
  let record;
  try {
    record = JSON.parse(recordText);
  } catch {
    throw new Error(".andy/baseline.json isn't JSON; pass --deploy-kind");
  }
  return recordedDeployKind(record);
}

const readIfExists = (file) => (existsSync(file) ? readFileSync(file, "utf8") : null);

function writeFile(dir, file, content) {
  const target = path.join(dir, file);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

/**
 * Environment for commands in the cloned repo. Its git hooks (lefthook) call `pnpm`, so when pnpm
 * isn't installed, a shim that runs it through npx goes first on PATH. No `GIT_*` variables, so
 * running this from a git hook can't write to the hook's repository (AI-20).
 */
function repoEnv() {
  const found = spawnSync("pnpm", ["--version"], { encoding: "utf8" });
  if (!found.error && found.status === 0) return cleanGitEnv();
  const bin = mkdtempSync(path.join(tmpdir(), "pnpm-shim-"));
  writeFileSync(path.join(bin, "pnpm"), '#!/bin/sh\nexec npx -y pnpm@10.28.0 "$@"\n', {
    mode: 0o755,
  });
  console.log("pnpm not on PATH; using npx pnpm@10.28.0");
  return cleanGitEnv({ ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` });
}

/**
 * Clones the repo, writes the baseline files, and pushes (empty repo) or opens a PR. Returns
 * { outcome, pr }: outcome "pushed" (to main), "pr" (opened, or already open from an earlier run:
 * pr is { number, url, sha }) or "unchanged" (already at this baseline).
 */
function filesCommand(repo, ref, kindFlag, environments = "prod-only") {
  const sha = resolveRef(ref);
  const branch = `baseline/${sha.slice(0, 7)}`;
  const open = openPr(ghApi, repo, branch);
  if (open) {
    console.log(`${repo}: baseline PR already open from ${branch}: ${open.url}`);
    return { outcome: "pr", pr: open };
  }
  const m = manifestAt(sha);
  const dir = mkdtempSync(path.join(tmpdir(), "baseline-"));
  const env = repoEnv();
  run("gh", ["repo", "clone", repo, dir, "--", "--quiet"], { env });
  const deployKind = deployKindFor(kindFlag, readIfExists(path.join(dir, ".andy/baseline.json")));
  console.log(`${repo}: deploy kind ${deployKind}`);
  const rendered = renderFiles(m, readAt(sha), { sha, ref, deployKind, environments });
  const empty =
    run("git", ["-C", dir, "rev-parse", "--verify", "HEAD"], { allowFail: true, env }).status !== 0;
  const starter = !existsSync(path.join(dir, "package.json"));
  // What the repo already had, so Prettier's fit (AI-424) can tell its files from the baseline's.
  const tracked = run("git", ["-C", dir, "ls-files", "-z"], { env }).stdout;
  const preexisting = new Set(tracked.split("\0").filter(Boolean));
  // Commit as the identity where this runs (e.g. a noreply address set in the folder), not the
  // clone's default: GitHub rejects pushes that would publish a private email.
  for (const [key, value] of Object.entries(gitIdentity()))
    if (value) run("git", ["-C", dir, "config", key, value], { env });

  for (const f of forRepo(rendered.managed, (p) => existsSync(path.join(dir, p))))
    writeFile(dir, f.path, f.content);
  for (const f of rendered.lines) {
    const target = path.join(dir, f.path);
    const existing = existsSync(target) ? readFileSync(target, "utf8") : "";
    writeFile(dir, f.path, mergeLines(existing, f.lines));
  }
  const notes = [];
  for (const f of seedsToWrite(rendered.seed, (p) => existsSync(path.join(dir, p)))) {
    writeFile(dir, f.path, f.content);
    if (f.ownAppNote && !starter) notes.push(`- \`${f.path}\`: ${f.ownAppNote}`);
  }
  if (starter) for (const f of rendered.starter) writeFile(dir, f.path, f.content);
  const needs = starter ? [] : readiness(dir, rendered.starter);
  for (const n of needs) notes.push(`- ${n}`);
  for (const n of notes) console.log(`${repo}: ${n.slice(2)}`);
  const date = new Date().toISOString().slice(0, 10);
  writeFile(
    dir,
    ".andy/baseline.json",
    baselineRecord({ source: m.source, sha, ref, date, deployKind }),
  );
  // Creates pnpm-lock.yaml for a starter repo (CI installs with --frozen-lockfile) and installs hooks.
  if (existsSync(path.join(dir, "package.json")))
    run("pnpm", ["install"], { cwd: dir, stdio: "inherit", env });
  // A starter brings `prettier --check .`; keep it off code the repo already had (AI-424).
  if (starter && !empty) {
    const written = new Set(
      [...rendered.managed, ...rendered.lines, ...rendered.seed, ...rendered.starter].map(
        (f) => f.path,
      ),
    );
    const fit = fitPrettier(dir, {
      preexisting,
      written,
      run: (c, a, o) => run(c, a, { ...o, env }),
    });
    for (const n of fit) console.log(`${repo}: ${n.slice(2)}`);
    notes.push(...fit);
  }

  run("git", ["-C", dir, "add", "-A"], { env });
  if (
    run("git", ["-C", dir, "diff", "--cached", "--quiet"], { allowFail: true, env }).status === 0
  ) {
    console.log(`${repo}: files already match baseline ${ref} (${sha.slice(0, 7)})`);
    return { outcome: "unchanged" };
  }
  const message = `Project baseline ${ref} (${sha.slice(0, 7)})`;
  run("git", ["-C", dir, "commit", "-q", "-m", message], { stdio: "inherit", env });
  if (empty) {
    run("git", ["-C", dir, "push", "-q", "origin", "HEAD:main"], { stdio: "inherit", env });
    console.log(`${repo}: pushed ${message} to main (empty repo)`);
    return { outcome: "pushed" };
  }
  run("git", ["-C", dir, "push", "-q", "origin", `HEAD:refs/heads/${branch}`], {
    stdio: "inherit",
    env,
  });
  const body = `${baselineReleaseNote(ref)}\n\n## Summary\n\nBrings this repo to the andy-intelligence project baseline at \`${ref}\` (${sha}). Generated by \`${CLI} files\`.${notes.length ? `\n\n**Before merging or the first deploy:**\n${notes.join("\n")}` : ""}\n\n${baselinePrSections(ref)}`;
  const pr = createPr(ghApi, repo, { head: branch, title: message, body });
  console.log(`${repo}: opened the baseline PR: ${pr.url}`);
  return { outcome: "pr", pr };
}

/**
 * Fills in what CI needs in an existing repo's package.json (AI-410: `repoReadiness`); returns
 * what's still missing, for the PR description.
 */
export function readiness(dir, starterFiles) {
  // One open file for the read and the write, so nothing can swap it in between (CodeQL).
  let fd;
  try {
    fd = openSync(path.join(dir, "package.json"), "r+");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  try {
    const starterText = (p) => starterFiles.find((f) => f.path === p)?.content;
    const r = repoReadiness(readFileSync(fd, "utf8"), (p) => existsSync(path.join(dir, p)), {
      pkg: JSON.parse(starterText("package.json")),
      nvmrc: starterText(".nvmrc"),
    });
    if (r.packageJson) {
      ftruncateSync(fd, 0);
      writeSync(fd, r.packageJson, 0);
    }
    for (const f of r.writes) writeFile(dir, f.path, f.content);
    if (r.added.length) console.log(`package.json: added ${r.added.join("; ")}`);
    return r.missing.map((m) => `CI needs ${m}`);
  } finally {
    closeSync(fd);
  }
}

/**
 * Adds the files the App can't write (workflows, agent settings; `heldToAdd`) to the App's
 * baseline PR branch, with Andy's `gh` login: only the missing ones, so a differing file stays
 * for review (AI-113).
 */
function finishCommand(repo, ref, branch, kindFlag) {
  const sha = resolveRef(ref);
  const m = manifestAt(sha);
  const dir = mkdtempSync(path.join(tmpdir(), "baseline-finish-"));
  const env = repoEnv();
  run("gh", ["repo", "clone", repo, dir, "--", "--quiet", "--branch", branch], { env });
  const deployKind = deployKindFor(kindFlag, readIfExists(path.join(dir, ".andy/baseline.json")));
  console.log(`${repo}: deploy kind ${deployKind}`);
  const rendered = renderFiles(m, readAt(sha), { sha, ref, deployKind });
  for (const [key, value] of Object.entries(gitIdentity()))
    if (value) run("git", ["-C", dir, "config", key, value], { env });
  const added = [];
  for (const f of heldToAdd(rendered, (p) => existsSync(path.join(dir, p)))) {
    writeFile(dir, f.path, f.content);
    added.push(f.path);
  }
  if (added.length === 0) {
    console.log(`${repo}: ${branch} already has every workflow and agent settings file`);
    return;
  }
  run("git", ["-C", dir, "add", "--", ...added], { env });
  const message = `Project baseline: workflows and agent settings (${sha.slice(0, 7)})`;
  run("git", ["-C", dir, "commit", "-q", "-m", message], { stdio: "inherit", env });
  run("git", ["-C", dir, "push", "-q", "origin", `HEAD:refs/heads/${branch}`], {
    stdio: "inherit",
    env,
  });
  console.log(`${repo}: pushed ${added.length} files to ${branch}:\n  ${added.join("\n  ")}`);
}

function printSections(results, log = console.log) {
  for (const r of results) {
    log(`${r.section}: ${r.status}${r.error ? ` (${r.error})` : ""}`);
    for (const d of r.diffs) {
      log(
        `  ${d.setting || "(whole)"}: want ${JSON.stringify(d.want)}, have ${JSON.stringify(d.have)}`,
      );
    }
  }
}

/**
 * The config for `repo`, with the control plane App's id on the baseline source so it may create
 * release tags (ADR-0168). The id is `release_tag_app_id` in source-only.json, not a lookup: the
 * App is private, and GitHub answers 404 when a `gh` login reads a private App by slug (AI-463).
 */
export function repoConfig(repo, config = loadConfig(), source = manifest().source) {
  if (repo.toLowerCase() !== source.toLowerCase()) return configFor(config, repo, source);
  const id = config.releaseTagAppId;
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error("source-only.json: release_tag_app_id must be the App's numeric id");
  }
  return configFor(config, repo, source, { tagAppId: id });
}

/**
 * The sections a project's baseline config can change (ADR-0217): ruleset rules it turns off or
 * keeps local, required checks its off workflows drop, and its managed files.
 */
export const CONFIG_SECTIONS = ["ruleset", "tags", "tag-create", "files"];

/**
 * AI-603: whether the repo's `.andy/baseline.json` says its project has a baseline config with
 * deviations: `{ configured, why }`. This CLI's `gh` login can't read the control plane's config,
 * so on such a repo `apply` would undo the deviations and `check` would report them as drift. The
 * record is only a reason to stop: no deviation is ever taken from it (ADR-0217). A record that
 * can't be read can't rule a config out, so it stops too.
 */
export function configGuard(recordText) {
  if (recordText === null || recordText === undefined) return { configured: false, why: null };
  let record;
  try {
    record = JSON.parse(recordText);
  } catch {
    return {
      configured: true,
      why: ".andy/baseline.json isn't JSON, so a baseline config can't be ruled out",
    };
  }
  const o = record && typeof record === "object" ? record.overrides : undefined;
  if (o === undefined || o === null) return { configured: false, why: null };
  const isMap = (m) => m !== null && typeof m === "object" && !Array.isArray(m);
  if (!isMap(o) || ![o.paths, o.rules].every((m) => m === undefined || isMap(m)))
    return { configured: true, why: ".andy/baseline.json has unreadable overrides" };
  const count = Object.keys(o.paths ?? {}).length + Object.keys(o.rules ?? {}).length;
  if (count === 0) return { configured: false, why: null };
  return {
    configured: true,
    why: `.andy/baseline.json records ${count} ${count === 1 ? "item" : "items"} this project turned off or keeps local`,
  };
}

/** The guard for `repo`: the source repo has no record; others read it from `main`. */
export function repoGuard(repo, read = readRemote, source = manifest().source) {
  if (repo.toLowerCase() === source.toLowerCase()) return { configured: false, why: null };
  return configGuard(read(repo, ".andy/baseline.json"));
}

/** Splits `names` by the guard: `{ run, skipped }`. */
export function guardSections(names, guard) {
  if (!guard.configured) return { run: names, skipped: [] };
  return {
    run: names.filter((n) => !CONFIG_SECTIONS.includes(n)),
    skipped: names.filter((n) => CONFIG_SECTIONS.includes(n)),
  };
}

/** `check`'s exit code when it skipped a section and found no drift: not compared, not ok. */
export const NOT_COMPARED = 3;

/** What `apply` and `check` print for the sections they skipped; null when none. */
export function skippedNote(skipped, guard) {
  if (skipped.length === 0) return null;
  return [
    ...skipped.map((n) => `${n}: skipped (${guard.why})`),
    "  This CLI can't read the project's baseline config, so it would undo those items or report them as drift (AI-603).",
    "  Use Apply settings and the status on the project's Settings → Platform files page instead: https://ai.andybernhagen.com/p/<project>/settings#baseline",
  ].join("\n");
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * Whether `apply` may run with this CLI (AI-973). The CLI applies the rulesets of its own tag;
 * when the repo's `.andy/baseline.json` records a newer baseline commit, it would write old
 * rules and still report `ok`. Returns `{ refuse }` with the reason when the record is ahead of
 * (or diverged from) the CLI's tag, `{ warn }` when that can't be told (no tag, unreadable
 * record, the compare failed), else `{}`. `readRecord()` returns the record's text or null.
 */
export function cliFreshness({ api, source, repo, tag, readRecord }) {
  if (repo.toLowerCase() === source.toLowerCase()) return {};
  if (!tag) return { warn: "this CLI pins no release tag, so its age wasn't checked" };
  let version;
  try {
    const record = readRecord();
    if (record === null) return {};
    version = JSON.parse(record).version;
  } catch (e) {
    return { warn: `couldn't read ${repo}'s .andy/baseline.json (${e.message}); age not checked` };
  }
  if (typeof version !== "string" || !SHA.test(version))
    return { warn: `${repo}'s .andy/baseline.json records no commit; age not checked` };
  const res = api("GET", `repos/${source}/compare/${tag}...${version}`);
  if (res.status !== 200)
    return { warn: `couldn't compare ${tag} with ${version.slice(0, 7)} (HTTP ${res.status})` };
  if (res.data?.status === "ahead" || res.data?.status === "diverged")
    return {
      refuse:
        `apply refused: this CLI (${tag}) is older than the baseline ${repo} records ` +
        `(${version.slice(0, 7)}). Run the newest tag's command from baseline_status or the runbook.`,
    };
  return {};
}

/**
 * `apply`. `fresh` checks the CLI's age first (AI-973); `guard` (AI-603), `gh` and `log` are for
 * tests.
 */
export async function applyCommand(
  repo,
  dryRun,
  { fresh = false, guard, gh = ghApi, log = console.log } = {},
) {
  if (fresh) {
    const age = cliFreshness({
      api: gh,
      source: manifest().source,
      repo,
      tag: cliTag(),
      readRecord: () => readRemote(repo, ".andy/baseline.json"),
    });
    if (age.warn) log(`warning: ${age.warn}`);
    if (age.refuse) {
      console.error(age.refuse);
      return 1;
    }
  }
  guard ??= repoGuard(repo);
  const { run: names, skipped } = guardSections(
    SECTIONS.map((s) => s.name),
    guard,
  );
  const config = repoConfig(repo);
  const note = skippedNote(skipped, guard);
  if (dryRun) {
    const results = await checkSections(gh, repo, config, names);
    printSections(results, log);
    if (note) log(note);
    log("dry run: nothing changed");
    return 0;
  }
  const results = await applySections(gh, repo, config, names);
  printSections(results, log);
  if (note) log(note);
  return results.some((r) => r.status !== "ok") ? 1 : 0;
}

/**
 * `check`: exit 1 on drift, else `NOT_COMPARED` when it skipped a section (AI-603), else 0. `gh`
 * and `log` are for tests.
 */
export async function checkCommand(
  repo,
  only,
  guard = repoGuard(repo),
  gh = ghApi,
  log = console.log,
) {
  const { run: names, skipped } = guardSections(only ?? ALL, guard);
  let failed = false;
  const settings = names.filter((n) => n !== "files");
  if (settings.length > 0) {
    const results = await checkSections(gh, repo, repoConfig(repo), settings);
    printSections(results, log);
    failed = results.some((r) => r.status === "drift");
  }
  if (names.includes("files")) {
    const m = manifest();
    if (repo === m.source) {
      console.log("files: skipped (this repo is the baseline source)");
    } else {
      const record = readRemote(repo, ".andy/baseline.json");
      if (record === null) {
        console.log("files: drift\n  .andy/baseline.json: missing (repo not onboarded)");
        failed = true;
      } else {
        const { version, ref } = JSON.parse(record);
        const deployKind = deployKindFor(undefined, record);
        const rendered = renderFiles(manifestAt(version), readAt(version), {
          sha: version,
          ref,
          deployKind,
        });
        const drift = fileDrift(rendered, (f) => readRemote(repo, f), {
          source: m.source,
          version,
        });
        console.log(
          `files: ${drift.length ? "drift" : "ok"} (baseline ${ref}, ${version.slice(0, 7)}, deploy kind ${deployKind})`,
        );
        for (const d of drift) console.log(`  ${d.path}: ${d.issue}`);
        failed ||= drift.length > 0;
      }
    }
  }
  const note = skippedNote(skipped, guard);
  if (note) log(note);
  if (failed) return 1;
  return skipped.length > 0 ? NOT_COMPARED : 0;
}

/** Parses argv into { command, repo, ref, branch, dryRun, only, deployKind, environments }. */
export function parseArgs(argv) {
  const [command, ...args] = argv;
  const repo = args[0] && !args[0].startsWith("--") ? args[0] : undefined;
  const rest = repo ? args.slice(1) : args;
  const opts = {
    command,
    repo,
    ref: undefined,
    branch: undefined,
    dryRun: false,
    only: undefined,
    deployKind: undefined,
    environments: undefined,
  };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--ref") opts.ref = rest[++i];
    else if (rest[i] === "--branch") opts.branch = rest[++i];
    else if (rest[i] === "--dry-run") opts.dryRun = true;
    else if (rest[i] === "--only") opts.only = rest[++i].split(",");
    else if (rest[i] === "--deploy-kind") opts.deployKind = checkDeployKind(rest[++i]);
    else if (rest[i] === "--environments") opts.environments = checkEnvironments(rest[++i]);
    else throw new Error(`unknown option ${rest[i]}`);
  }
  if (!["onboard", "files", "apply", "check", "finish", "token"].includes(command))
    throw new Error(`unknown command ${command}`);
  if (repo !== undefined && !/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new Error("repo must be owner/name");
  if (command === "finish" && !opts.ref) throw new Error("finish needs --ref <sha>");
  if (command === "finish" && !/^baseline\/[a-z0-9-]{1,60}$/.test(opts.branch ?? ""))
    throw new Error("finish needs --branch baseline/<name> (the App's baseline PR branch)");
  if (opts.deployKind && !["onboard", "files", "finish"].includes(command))
    throw new Error(`${command} takes no --deploy-kind (it reads .andy/baseline.json)`);
  if (opts.environments && !["onboard", "files"].includes(command))
    throw new Error(`${command} takes no --environments (only onboard and files seed infra/)`);
  const unknown = (opts.only ?? []).filter((n) => !ALL.includes(n));
  if (unknown.length > 0) throw new Error(`unknown --only section(s): ${unknown.join(", ")}`);
  return opts;
}

/**
 * What's left after `onboard`, or null when nothing is. `token` and `agent` are the token steps' results,
 * `checked` check's exit code, `outcome` what `files` did ("pushed": a new repo, whose checks
 * haven't run on a PR yet).
 */
export function nextSteps({ outcome, token, agent, checked }, repo) {
  const steps = [];
  if (token === "missing" || agent === "missing")
    steps.push(
      `Set the reviewer token: \`${CLI} token ${repo}\` (asks for it hidden, or reads $${TOKEN_SECRET}).`,
    );
  if (agent === "unsupported")
    steps.push(
      `GitHub gave ${repo} no environments, so agent runs read the repo secret, which any branch's run can read: make the repo public or use GitHub Pro, then \`${CLI} token ${repo}\`.`,
    );
  if (checked === NOT_COMPARED)
    steps.push(
      "The project's baseline config covers the skipped settings: press Apply settings on its Settings → Platform files page.",
    );
  else if (checked !== 0) steps.push(`Fix the drift above, then \`${CLI} check ${repo}\` exits 0.`);
  if (outcome === "pushed") steps.push("Open a first PR so every check runs once.");
  if (steps.length === 0) return null;
  return ["Next:", ...steps.map((s, i) => `  ${i + 1}. ${s}`)].join("\n");
}

/** `onboard`, end to end (AI-410). */
async function onboardCommand(o, repo, ref) {
  const io = realIo();
  // First, so the baseline PR's review checks run with it.
  const source = tokenSource(io);
  const token = await ensureReviewerToken(ghApi, repo, io, source);
  const agent = await ensureAgentEnvironment(ghApi, repo, io, source);
  const { outcome, pr } = filesCommand(repo, ref, o.deployKind, o.environments);
  if (outcome === "pr" && !(await landPr(ghApi, repo, pr, io, CLI))) return 1;
  const applied = await applyCommand(repo, false);
  console.log("\nChecking...");
  const checked = await checkCommand(repo);
  const next = nextSteps({ outcome, token, agent, checked }, repo);
  console.log(next ?? `\n${repo} is onboarded: settings applied, check passes.`);
  return onboardExit({ applied, checked, token, agent });
}

async function main(argv) {
  const o = parseArgs(argv);
  const repo = o.repo ?? defaultRepo();
  const ref = () => o.ref ?? defaultRef();
  if (o.command === "files") {
    filesCommand(repo, ref(), o.deployKind, o.environments);
    return 0;
  }
  if (o.command === "apply") return applyCommand(repo, o.dryRun, { fresh: true });
  if (o.command === "check") return checkCommand(repo, o.only);
  if (o.command === "finish") {
    finishCommand(repo, o.ref, o.branch, o.deployKind);
    return 0;
  }
  if (o.command === "token") {
    const io = realIo();
    const source = tokenSource(io);
    const results = [
      await ensureReviewerToken(ghApi, repo, io, source),
      await ensureAgentEnvironment(ghApi, repo, io, source),
    ];
    return results.includes("missing") ? 1 : 0;
  }
  return onboardCommand(o, repo, ref());
}

// Through `npx`, argv[1] is the bin symlink, so compare real paths.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e.message);
      process.exitCode = 2;
    },
  );
}
