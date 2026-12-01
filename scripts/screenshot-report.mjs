#!/usr/bin/env node
// Screenshot report (AI-464, ADR-0176): shows a PR's changed screens, before and after, in its
// description. Screenshots inform; they never fail a check. A PR's code never runs here. Its UI
// screenshots check (a pull_request run with a read-only token) renders the base and the PR and
// uploads the screens that differ as the `screenshot-changes` artifact (scripts/screenshot-diff.mjs).
// This script runs in screenshot-report.yml, from the default branch's checkout, when that check
// finishes:
//   `find`     names the PR and the run (from RUN_ID, or the newest run on PR's head); the action
//              downloads the artifact.
//   (default)  checks the files, stores them on the storage branch under `pr-<n>/before|after/`
//              (a plain push, never forced) and writes the before-and-after table between the
//              markers in the PR description (scripts/screenshot-table.mjs). With no artifact from
//              a passed check, it removes a table left by an earlier push.
//
// Everything from the PR is untrusted: the images, the branch name, the description. Only regular
// `*.png` files with a safe name and a PNG signature are taken, within the caps below; they are
// stored as blobs and never checked out; nothing from the PR reaches a shell. The PR is found from
// the run's own head commit and branch as GitHub reports them, never from the artifact.
//
// Env: GH_TOKEN, GH_REPO (owner/repo); `find`: RUN_ID or PR, SCREENSHOTS_WORKFLOW (file name);
// default: PR, RENDERED_SHA (the head `find` saw), IMAGES_DIR (the downloaded artifact; empty:
// remove the table), STORAGE_BRANCH (default `screenshots`), REMOTE_URL (tests only).
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanGitEnv } from "./git-env.mjs";
import { SAFE_NAME, buildTable, replaceSection } from "./screenshot-table.mjs";

/** Caps (ADR-0028): one report stores at most this much. */
export const MAX_IMAGES = 60;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** GitHub's limit on a PR description. */
const MAX_BODY_CHARS = 65536;
/** A push to the storage branch is tried this often when another report got there first. */
const MAX_PUSH_TRIES = 3;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const NUMBER = /^[1-9][0-9]{0,8}$/;
const RUN = /^[1-9][0-9]{0,18}$/;
const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
/** The artifact platform/actions/ui-screenshots uploads when screens changed on a PR. */
export const ARTIFACT = "screenshot-changes";
const BOT = {
  name: "github-actions[bot]",
  email: "41898282+github-actions[bot]@users.noreply.github.com",
};

/** A problem that fails the run with a message for the job log; nothing was written. */
export class ReportError extends Error {}
/** A normal reason to do nothing (the PR moved on, a fork, a private repo): the run passes. */
export class Skip extends Error {}

/** A branch name git accepts and that is safe in a refspec: no `..`, `@{`, spaces or controls. */
export function isSafeBranch(name) {
  return (
    typeof name === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(name) &&
    !/\.\.|\/\/|\/\.|\.lock(\/|$)|[/.]$/.test(name)
  );
}

/** The first 8 bytes of a file, opened once (no check-then-use). */
function signatureOf(path) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(8);
    return buf.subarray(0, readSync(fd, buf, 0, 8, 0));
  } finally {
    closeSync(fd);
  }
}

/**
 * The images in `dir` (flat): names, sorted; none when the folder is missing. Throws ReportError
 * on anything that is not a regular, safely named PNG, or past a cap, so a bad upload stores
 * nothing. `budget.bytes` carries the total across folders.
 */
export function pickImages(dir, budget = { bytes: 0 }) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  if (names.length > MAX_IMAGES) {
    throw new ReportError(`${names.length} files in one folder; the cap is ${MAX_IMAGES}`);
  }
  for (const name of names) {
    const shown = JSON.stringify(name.slice(0, 80));
    if (!SAFE_NAME.test(name)) throw new ReportError(`not a safe image name: ${shown}`);
    const stat = lstatSync(join(dir, name));
    if (!stat.isFile()) throw new ReportError(`not a regular file: ${shown}`);
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new ReportError(`${shown} is ${stat.size} bytes; the cap is ${MAX_IMAGE_BYTES}`);
    }
    budget.bytes += stat.size;
    if (budget.bytes > MAX_TOTAL_BYTES) {
      throw new ReportError(`the images pass ${MAX_TOTAL_BYTES} bytes in all`);
    }
    if (!signatureOf(join(dir, name)).equals(PNG_SIGNATURE)) {
      throw new ReportError(`not a PNG: ${shown}`);
    }
  }
  return names;
}

/**
 * The artifact's screens: `after/` holds every changed or new screen, `before/` the base's render
 * of the changed ones. Nothing else may be in the artifact.
 * @returns {{ name: string, isNew: boolean }[]}
 */
export function pickScreens(dir) {
  let top;
  try {
    top = readdirSync(dir);
  } catch {
    throw new ReportError("the screenshot run's artifact is missing");
  }
  for (const entry of top) {
    if (entry !== "before" && entry !== "after") {
      throw new ReportError(
        `unexpected entry in the artifact: ${JSON.stringify(entry.slice(0, 80))}`,
      );
    }
    if (!lstatSync(join(dir, entry)).isDirectory()) {
      throw new ReportError(`${entry} is not a folder in the artifact`);
    }
  }
  const budget = { bytes: 0 };
  const after = pickImages(join(dir, "after"), budget);
  const before = new Set(pickImages(join(dir, "before"), budget));
  if (after.length === 0) throw new ReportError("the artifact holds no after images");
  for (const name of before) {
    if (!after.includes(name)) throw new ReportError(`a before image has no after: "${name}"`);
  }
  return after.map((name) => ({ name, isNew: !before.has(name) }));
}

/** What a report may act on, from GitHub's pull request object. */
export function checkPull(pull, { repo, renderedSha }) {
  if (pull?.state !== "open") throw new Skip("the PR is not open");
  const headRepo = String(pull.head?.repo?.full_name ?? "");
  if (headRepo.toLowerCase() !== repo.toLowerCase()) {
    throw new Skip("the PR comes from a fork; a report is written only for this repo's branches");
  }
  if (!SHA.test(String(pull.head?.sha))) {
    throw new ReportError("GitHub returned no head commit for the PR");
  }
  if (renderedSha !== null && pull.head.sha !== renderedSha) {
    throw new Skip(
      `the PR moved on since the screenshots were rendered (${renderedSha.slice(0, 7)} → ${pull.head.sha.slice(0, 7)}); its next run reports`,
    );
  }
  if (!Number.isInteger(pull.number) || pull.number < 1) {
    throw new ReportError("GitHub returned no number for the PR");
  }
  return {
    number: pull.number,
    headSha: pull.head.sha,
    isPrivate: pull.base?.repo?.private !== false,
    defaultBranch: String(pull.base?.repo?.default_branch ?? ""),
    body: typeof pull.body === "string" ? pull.body : "",
  };
}

const sameRepo = (run, repo) =>
  String(run?.head_repository?.full_name ?? "").toLowerCase() === repo.toLowerCase();

/**
 * `find`: the PR, its head and the screenshot run whose artifact to publish. `runId` is null when
 * the run passed with no changed screen (an old table is removed). Throws Skip when there is
 * nothing to do, ReportError on bad input.
 * @returns {{ pr: number, headSha: string, runId: string | null }}
 */
export function findRun({ env, gh }) {
  const repo = String(env.GH_REPO ?? "");
  const workflow = String(env.SCREENSHOTS_WORKFLOW || "ui-screenshots.yml");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  if (!WORKFLOW_FILE.test(workflow)) throw new ReportError("SCREENSHOTS_WORKFLOW is not a file");
  const path = `.github/workflows/${workflow}`;
  // Only a pull_request run of this repo's branch, by the screenshot workflow, counts.
  const counts = (r) =>
    r?.event === "pull_request" && sameRepo(r, repo) && String(r.path ?? "").split("@")[0] === path;

  let run;
  let pull;
  if (env.RUN_ID) {
    const runId = String(env.RUN_ID);
    if (!RUN.test(runId)) throw new ReportError("RUN_ID must be a number");
    run = gh(["api", `repos/${repo}/actions/runs/${runId}`]);
    if (!counts(run)) throw new Skip("not a pull request run of this repo's screenshot check");
    if (!isSafeBranch(run.head_branch) || !SHA.test(String(run.head_sha))) {
      throw new Skip("the run's branch name has characters a report does not look up");
    }
    const owner = repo.split("/")[0];
    const open = gh([
      "api",
      `repos/${repo}/pulls?state=open&head=${owner}:${encodeURIComponent(run.head_branch)}&per_page=20`,
    ]);
    const matches = (Array.isArray(open) ? open : []).filter((p) => p?.head?.sha === run.head_sha);
    if (matches.length === 0) {
      throw new Skip("no open PR has the run's commit as its head; its next run reports");
    }
    // One branch open against two bases: the run rendered one base and doesn't say which.
    if (matches.length > 1) {
      throw new Skip("more than one open PR has this branch; start the report with a PR number");
    }
    const match = matches[0];
    pull = checkPull(match, { repo, renderedSha: run.head_sha });
  } else {
    const pr = String(env.PR ?? "");
    if (!NUMBER.test(pr)) throw new ReportError("PR must be a number");
    pull = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha: null });
    const listed = gh([
      "api",
      `repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${pull.headSha}&event=pull_request&per_page=20`,
    ]);
    // Newest first.
    run = (Array.isArray(listed?.workflow_runs) ? listed.workflow_runs : []).find(
      (r) => r?.head_sha === pull.headSha && counts(r),
    );
    if (!run) throw new Skip("the screenshot check has not run on the PR's head yet");
  }
  if (run.status !== "completed") throw new Skip("the screenshot check is still running");
  const runId = String(run.id);
  if (!RUN.test(runId)) throw new ReportError("unexpected run id");
  const artifacts = gh(["api", `repos/${repo}/actions/runs/${runId}/artifacts?name=${ARTIFACT}`]);
  const found = (Array.isArray(artifacts?.artifacts) ? artifacts.artifacts : []).some(
    (a) => a?.name === ARTIFACT && a.expired !== true,
  );
  if (found) return { pr: pull.number, headSha: pull.headSha, runId };
  if (run.conclusion === "success") return { pr: pull.number, headSha: pull.headSha, runId: null };
  throw new Skip("the screenshot check did not pass and compared no screens");
}

/**
 * Stores the screens on the storage branch as `<folder>/before|after/<name>`, replacing what the
 * folder held. Blobs are written straight into a new tree on top of the branch's head (fetched
 * without blobs, nothing checked out); a missing branch starts with no parent. A push that loses
 * to another report is tried again on the new head.
 * @returns {string} the storage commit that holds the images
 */
export function storeImages({ remoteUrl, branch, folder, imagesDir, screens, message }) {
  const work = mkdtempSync(join(tmpdir(), "screenshot-report-"));
  // No hooks, no credential helper, no prompts: only the URL's token is used.
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-C", work, ...args],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...cleanGitEnv(),
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: BOT.name,
          GIT_AUTHOR_EMAIL: BOT.email,
          GIT_COMMITTER_NAME: BOT.name,
          GIT_COMMITTER_EMAIL: BOT.email,
        },
      },
    ).trim();
  const ref = `refs/heads/${branch}`;
  try {
    git("init", "-q");
    git("remote", "add", "origin", remoteUrl);
    const blobs = [];
    for (const { name, isNew } of screens) {
      for (const side of isNew ? ["after"] : ["before", "after"]) {
        const sha = git("hash-object", "-w", "--", join(imagesDir, side, name));
        blobs.push(`100644,${sha},${folder}/${side}/${name}`);
      }
    }
    for (let attempt = 1; ; attempt++) {
      let parent = null;
      let listed;
      try {
        listed = git("ls-remote", "--heads", "origin", ref);
      } catch {
        throw new ReportError("could not read the storage branch");
      }
      if (listed) {
        git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", ref);
        parent = git("rev-parse", "FETCH_HEAD");
        git("read-tree", parent);
      } else git("read-tree", "--empty");
      git("rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", folder);
      for (const blob of blobs) git("update-index", "--add", "--cacheinfo", blob);
      const tree = git("write-tree", "--missing-ok");
      if (parent && tree === git("rev-parse", `${parent}^{tree}`)) return parent;
      const commit = git("commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message);
      try {
        git("push", "-q", "origin", `${commit}:${ref}`);
        return commit;
      } catch {
        if (attempt >= MAX_PUSH_TRIES) {
          throw new ReportError("the push to the storage branch was refused");
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Refuses the default branch and any protected branch as the storage branch. */
function checkStorage({ gh, repo, branch, defaultBranch }) {
  if (!isSafeBranch(branch)) throw new ReportError("STORAGE_BRANCH is not a safe branch name");
  if (!defaultBranch || branch === defaultBranch) {
    throw new ReportError("the storage branch must not be the default branch");
  }
  const guarded = gh(["api", `repos/${repo}/branches?protected=true&per_page=100`]);
  if (!Array.isArray(guarded) || guarded.some((b) => b?.name === branch)) {
    throw new ReportError("the storage branch is protected; a report pushes only where it may");
  }
}

/**
 * The whole publish step. `gh(args, input?)` calls the GitHub API and returns parsed JSON.
 * @returns {{ screens: number, sha: string | null, table: "updated" | "unchanged" | "removed" | "skipped", note?: string }}
 */
export function report({ env, gh }) {
  const repo = String(env.GH_REPO ?? "");
  const pr = String(env.PR ?? "");
  const renderedSha = String(env.RENDERED_SHA ?? "");
  const branch = String(env.STORAGE_BRANCH || "screenshots");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  if (!NUMBER.test(pr)) throw new ReportError("PR must be a number");
  if (!SHA.test(renderedSha)) throw new ReportError("RENDERED_SHA must be a full commit SHA");

  const screens = env.IMAGES_DIR ? pickScreens(String(env.IMAGES_DIR)) : [];
  const pull = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  if (pull.isPrivate) throw new Skip("raw image URLs need a public repo");

  let sha = null;
  let table = null;
  if (screens.length > 0) {
    checkStorage({ gh, repo, branch, defaultBranch: pull.defaultBranch });
    const folder = `pr-${pull.number}`;
    sha = storeImages({
      remoteUrl: env.REMOTE_URL || `https://x-access-token:${env.GH_TOKEN}@github.com/${repo}.git`,
      branch,
      folder,
      imagesDir: String(env.IMAGES_DIR),
      screens,
      message: `Screenshots of PR #${pull.number} at ${renderedSha.slice(0, 7)}`,
    });
    const [owner, name] = repo.split("/");
    table = buildTable({
      owner,
      repo: name,
      sha,
      folder,
      screens,
      note: `CI rendered these screens differently on this PR (${renderedSha.slice(0, 7)}) than on its base. Information only: it fails no check.${screens.length >= MAX_IMAGES ? ` Only the first ${MAX_IMAGES} are shown.` : ""}`,
    });
  }
  // The PR is read again: the description may have been edited while the images were stored.
  const now = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  const body = replaceSection(now.body, table);
  const result = { screens: screens.length, sha };
  if (body === now.body) return { ...result, table: "unchanged" };
  if (body.length > MAX_BODY_CHARS) {
    return { ...result, table: "skipped", note: "the PR description would pass GitHub's limit" };
  }
  gh(["api", "-X", "PATCH", `repos/${repo}/pulls/${pr}`, "--input", "-"], JSON.stringify({ body }));
  return { ...result, table: table ? "updated" : "removed" };
}

function ghCli(args, input) {
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  return out.trim() ? JSON.parse(out) : null;
}

const say = (line) => {
  process.stdout.write(`${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

/** Runs `step`; a Skip passes with its reason, a ReportError fails with it. */
function guarded(step) {
  try {
    step();
  } catch (err) {
    if (err instanceof Skip) return say(`Screenshot report: nothing to do, ${err.message}.`);
    if (!(err instanceof ReportError)) throw err;
    process.stdout.write(`::error title=screenshot-report::${err.message}\n`);
    say(`Screenshot report: nothing written, ${err.message}.`);
    process.exitCode = 1;
  }
}

function main() {
  if (process.argv[2] === "find") {
    return guarded(() => {
      const { pr, headSha, runId } = findRun({ env: process.env, gh: ghCli });
      appendFileSync(
        process.env.GITHUB_OUTPUT,
        `pr=${pr}\nhead_sha=${headSha}\nrun_id=${runId ?? ""}\n`,
      );
      process.stdout.write(
        runId
          ? `PR #${pr}: changed screens from run ${runId} on ${headSha}.\n`
          : `PR #${pr}: no screen changed on ${headSha}.\n`,
      );
    });
  }
  guarded(() => {
    if (process.env.IMAGES_DIR && !existsSync(process.env.IMAGES_DIR)) {
      throw new ReportError("the screenshot run's artifact was not downloaded");
    }
    const r = report({ env: process.env, gh: ghCli });
    say(
      r.screens === 0
        ? `Screenshot report: no screen changed; before-and-after table ${r.table}.`
        : `Screenshot report: ${r.screens} changed screen(s) stored in ${r.sha}; before-and-after table ${r.table}${r.note ? ` (${r.note})` : ""}.`,
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
