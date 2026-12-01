#!/usr/bin/env node
// Screenshot refresh (AI-442, ADR-0176). A PR's code never runs here. Its UI screenshots check
// (a pull_request run with a read-only token) renders the stored images again when it fails and
// uploads them as the `screenshot-refresh` artifact. This script runs in screenshot-refresh.yml,
// from the default branch's checkout:
//   `find`     reads the PR and names that run (the job's own token); the action downloads the
//              artifact.
//   (default)  with a 1-hour repo token from the control plane, checks the files, commits the
//              changed ones to the PR branch (a plain push, never forced) and rewrites the
//              before-and-after table in the PR description (scripts/screenshot-table.mjs).
//
// Everything from the PR is untrusted: the rendered files, the branch name, the description.
// Only regular `*.png` files with a safe name and a PNG signature are taken, within the caps
// below; only the stored-screenshots folder of the PR head is checked out, and none of its code
// runs; nothing from the PR reaches a shell.
//
// Env: GH_TOKEN, GH_REPO (owner/repo), PR (number); `find`: SCREENSHOTS_WORKFLOW (file name);
// default: RENDERED_SHA (the head `find` saw), IMAGES_DIR (downloaded images; empty: table only),
// SCREENSHOTS_DIR (default apps/web/e2e/__screenshots__), ACTOR (the token's bot login),
// REMOTE_URL (tests only).
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  closeSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanGitEnv } from "./git-env.mjs";
import { buildTable, replaceSection } from "./screenshot-table.mjs";

/** Caps (ADR-0028): a run commits at most this much. */
export const MAX_IMAGES = 400;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** GitHub's limit on a PR description. */
const MAX_BODY_CHARS = 65536;
/** Pages of 100 changed files read for the table (GitHub lists at most 3,000). */
const MAX_FILE_PAGES = 30;

const IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}\.png$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const FOLDER = /^(?!.*\.\.)[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
/** The artifact platform/actions/ui-screenshots uploads when its checks fail on a PR. */
export const ARTIFACT = "screenshot-refresh";

/** A problem that stops the run with a message for the job log; nothing was pushed. */
export class RefreshError extends Error {}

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
 * The rendered images in `dir` (flat): names, sorted. Throws RefreshError on anything that is
 * not a regular, safely named PNG, or past a cap, so a bad upload commits nothing.
 */
export function pickImages(dir) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    throw new RefreshError("the screenshot run uploaded no screenshots");
  }
  if (names.length === 0) throw new RefreshError("the screenshot run uploaded no screenshots");
  if (names.length > MAX_IMAGES) {
    throw new RefreshError(`${names.length} files rendered; the cap is ${MAX_IMAGES}`);
  }
  let total = 0;
  for (const name of names) {
    const shown = JSON.stringify(name.slice(0, 80));
    if (!IMAGE_NAME.test(name)) throw new RefreshError(`not a safe image name: ${shown}`);
    const stat = lstatSync(join(dir, name));
    if (!stat.isFile()) throw new RefreshError(`not a regular file: ${shown}`);
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new RefreshError(`${shown} is ${stat.size} bytes; the cap is ${MAX_IMAGE_BYTES}`);
    }
    total += stat.size;
    if (total > MAX_TOTAL_BYTES) {
      throw new RefreshError(`rendered images pass ${MAX_TOTAL_BYTES} bytes in all`);
    }
    if (!signatureOf(join(dir, name)).equals(PNG_SIGNATURE)) {
      throw new RefreshError(`not a PNG: ${shown}`);
    }
  }
  return names;
}

/** What a refresh may act on, from GitHub's pull request object. Throws RefreshError otherwise. */
export function checkPull(pull, { repo, renderedSha }) {
  if (pull?.state !== "open") throw new RefreshError("the PR is not open");
  const headRepo = String(pull.head?.repo?.full_name ?? "");
  if (headRepo.toLowerCase() !== repo.toLowerCase()) {
    throw new RefreshError("the PR comes from a fork; a refresh pushes only to this repo");
  }
  if (!SHA.test(String(pull.head?.sha)) || !SHA.test(String(pull.base?.sha))) {
    throw new RefreshError("GitHub returned no head or base commit for the PR");
  }
  if (renderedSha !== null && pull.head.sha !== renderedSha) {
    throw new RefreshError(
      `the PR branch moved since the refresh started (${renderedSha.slice(0, 7)} → ${pull.head.sha.slice(0, 7)}); start it again`,
    );
  }
  if (!isSafeBranch(pull.head.ref) || !isSafeBranch(pull.base?.ref)) {
    throw new RefreshError("the PR's branch name has characters a refresh does not push to");
  }
  if (pull.head.ref === pull.base.repo?.default_branch) {
    throw new RefreshError("a refresh never pushes to the default branch");
  }
  return {
    headSha: pull.head.sha,
    headRef: pull.head.ref,
    baseRef: pull.base.ref,
    isPrivate: pull.base.repo?.private !== false,
    body: typeof pull.body === "string" ? pull.body : "",
  };
}

/** GitHub's compare `files` as the table's `{ path, status }`; a rename is removed + added. */
export function filesOfCompare(files) {
  const out = [];
  for (const f of Array.isArray(files) ? files : []) {
    if (typeof f?.filename !== "string") continue;
    if (f.status === "renamed" && typeof f.previous_filename === "string") {
      out.push({ path: f.previous_filename, status: "removed" });
      out.push({ path: f.filename, status: "added" });
    } else if (f.status === "added" || f.status === "copied") {
      out.push({ path: f.filename, status: "added" });
    } else if (f.status === "removed") out.push({ path: f.filename, status: "removed" });
    else out.push({ path: f.filename, status: "modified" });
  }
  return out;
}

/** Fails unless every part of `folder` under `root` is a real directory (no symlink). */
function assertRealFolder(root, folder) {
  let at = root;
  for (const part of folder.split("/")) {
    at = join(at, part);
    let stat;
    try {
      stat = lstatSync(at);
    } catch {
      throw new RefreshError(`the PR has no ${folder} folder`);
    }
    if (!stat.isDirectory()) throw new RefreshError(`${folder} is not a plain folder in the PR`);
  }
}

/**
 * Commits the images to the PR branch. Checks out only `folder` of `headSha` (sparse), copies
 * the images in, and pushes a new commit on top of `headSha` unless nothing changed.
 * @returns {{ sha: string, changed: string[] }} the branch head after the run
 */
export function commitImages({ remoteUrl, headSha, headRef, folder, imagesDir, images, actor }) {
  const work = mkdtempSync(join(tmpdir(), "screenshot-refresh-"));
  // No hooks, no credential helper, no prompts: only the URL's token is used.
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "credential.helper=", "-C", work, ...args],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...cleanGitEnv(), GIT_TERMINAL_PROMPT: "0" },
      },
    ).trim();
  try {
    git("init", "-q");
    git("config", "core.symlinks", "false");
    git("sparse-checkout", "set", "--no-cone", `/${folder}/`);
    try {
      git("fetch", "-q", "--depth", "1", remoteUrl, headSha);
    } catch {
      throw new RefreshError("could not fetch the PR head");
    }
    git("checkout", "-q", "--detach", "FETCH_HEAD");
    assertRealFolder(work, folder);
    for (const name of images) copyFileSync(join(imagesDir, name), join(work, folder, name));
    git("add", "--", folder);
    const changed = git("diff", "--cached", "--name-only").split("\n").filter(Boolean);
    if (changed.length === 0) return { sha: headSha, changed };
    git(
      "-c",
      `user.name=${actor.name}`,
      "-c",
      `user.email=${actor.email}`,
      "commit",
      "-q",
      "-m",
      `Screenshots: refresh ${changed.length} stored image${changed.length === 1 ? "" : "s"}`,
    );
    const sha = git("rev-parse", "HEAD");
    try {
      git("push", "-q", remoteUrl, `${sha}:refs/heads/${headRef}`);
    } catch {
      throw new RefreshError("the push was refused: the PR branch moved; start the refresh again");
    }
    return { sha, changed };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Refuses a protected branch, then commits the images to the PR branch as the token's bot. */
function commitTo({ env, gh, repo, pull, folder, images }) {
  const ref = pull.headRef.split("/").map(encodeURIComponent).join("/");
  if (gh(["api", `repos/${repo}/branches/${ref}`])?.protected !== false) {
    throw new RefreshError(
      "the PR's branch is protected; a refresh pushes only to unprotected branches",
    );
  }
  const login = String(env.ACTOR || "github-actions[bot]");
  const user = gh(["api", `users/${encodeURIComponent(login)}`]);
  return commitImages({
    remoteUrl: env.REMOTE_URL || `https://x-access-token:${env.GH_TOKEN}@github.com/${repo}.git`,
    headSha: pull.headSha,
    headRef: pull.headRef,
    folder,
    imagesDir: env.IMAGES_DIR,
    images,
    actor: { name: login, email: `${user?.id ?? 0}+${login}@users.noreply.github.com` },
  });
}

/**
 * `find`: the PR's head and the run of the screenshot workflow on it that uploaded images.
 * `runId` is null when that run passed (nothing to commit; the table is still written). Throws
 * RefreshError when the run is missing, unfinished, or failed without rendering images.
 * @returns {{ headSha: string, runId: string | null }}
 */
export function findRun({ env, gh }) {
  const repo = String(env.GH_REPO ?? "");
  const pr = String(env.PR ?? "");
  const workflow = String(env.SCREENSHOTS_WORKFLOW || "ui-screenshots.yml");
  if (!REPO.test(repo)) throw new RefreshError("GH_REPO must be owner/repo");
  if (!/^[1-9][0-9]{0,8}$/.test(pr)) throw new RefreshError("PR must be a number");
  if (!WORKFLOW_FILE.test(workflow)) throw new RefreshError("SCREENSHOTS_WORKFLOW is not a file");
  const { headSha } = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), {
    repo,
    renderedSha: null,
  });
  const listed = gh([
    "api",
    `repos/${repo}/actions/workflows/${workflow}/runs?head_sha=${headSha}&event=pull_request&per_page=20`,
  ]);
  // Newest first. Only a pull_request run of this repo on the PR's head counts.
  const run = (Array.isArray(listed?.workflow_runs) ? listed.workflow_runs : []).find(
    (r) =>
      r?.head_sha === headSha &&
      r.event === "pull_request" &&
      String(r.head_repository?.full_name ?? "").toLowerCase() === repo.toLowerCase(),
  );
  if (!run) {
    throw new RefreshError(
      "the screenshot check has not run on the PR's head yet; start again when it has",
    );
  }
  if (run.status !== "completed") {
    throw new RefreshError(
      "the screenshot check is still running on the PR's head; start again when it finishes",
    );
  }
  const runId = String(run.id);
  if (!/^[1-9][0-9]{0,18}$/.test(runId)) throw new RefreshError("unexpected run id");
  const artifacts = gh(["api", `repos/${repo}/actions/runs/${runId}/artifacts?name=${ARTIFACT}`]);
  const found = (Array.isArray(artifacts?.artifacts) ? artifacts.artifacts : []).some(
    (a) => a?.name === ARTIFACT && a.expired !== true,
  );
  if (found) return { headSha, runId };
  if (run.conclusion === "success") return { headSha, runId: null };
  throw new RefreshError(
    "the screenshot check failed without rendering new images: a spec fails for a reason other than an image, or the images expired; fix the spec or rerun the check",
  );
}

/**
 * The whole publish step. `gh(args, input?)` calls the GitHub API and returns parsed JSON.
 * @returns {{ sha: string, changed: string[], table: "updated" | "unchanged" | "skipped", note?: string }}
 */
export function refresh({ env, gh }) {
  const repo = String(env.GH_REPO ?? "");
  const pr = String(env.PR ?? "");
  const renderedSha = String(env.RENDERED_SHA ?? "");
  const folder = String(env.SCREENSHOTS_DIR || "apps/web/e2e/__screenshots__").replace(/\/+$/, "");
  if (!REPO.test(repo)) throw new RefreshError("GH_REPO must be owner/repo");
  if (!/^[1-9][0-9]{0,8}$/.test(pr)) throw new RefreshError("PR must be a number");
  if (!SHA.test(renderedSha)) throw new RefreshError("RENDERED_SHA must be a full commit SHA");
  if (!FOLDER.test(folder)) throw new RefreshError("SCREENSHOTS_DIR is not a safe folder path");

  // No images: the screenshot check passed, so only the table is written.
  const images = env.IMAGES_DIR ? pickImages(String(env.IMAGES_DIR)) : [];
  const pull = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  let sha = renderedSha;
  let changed = [];
  if (images.length > 0) ({ sha, changed } = commitTo({ env, gh, repo, pull, folder, images }));

  if (pull.isPrivate) {
    return { sha, changed, table: "skipped", note: "raw image URLs need a public repo" };
  }
  const [owner, name] = repo.split("/");
  const files = [];
  let baseSha = "";
  for (let page = 1; page <= MAX_FILE_PAGES; page++) {
    const cmp = gh([
      "api",
      `repos/${repo}/compare/${encodeURIComponent(pull.baseRef)}...${sha}?per_page=100&page=${page}`,
    ]);
    baseSha = String(cmp?.merge_base_commit?.sha ?? "");
    const batch = Array.isArray(cmp?.files) ? cmp.files : [];
    files.push(...filesOfCompare(batch));
    if (batch.length < 100) break;
  }
  const table = buildTable({ owner, repo: name, baseSha, headSha: sha, files });
  const body = replaceSection(pull.body, table);
  if (body === pull.body) return { sha, changed, table: "unchanged" };
  if (body.length > MAX_BODY_CHARS) {
    return { sha, changed, table: "skipped", note: "the PR description would pass GitHub's limit" };
  }
  gh(["api", "-X", "PATCH", `repos/${repo}/pulls/${pr}`, "--input", "-"], JSON.stringify({ body }));
  return { sha, changed, table: "updated" };
}

function ghCli(args, input) {
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  return out.trim() ? JSON.parse(out) : null;
}

function main() {
  if (process.argv[2] === "find") return mainFind();
  const say = (line) => {
    process.stdout.write(`${line}\n`);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  };
  try {
    const r = refresh({ env: process.env, gh: ghCli });
    say(
      r.changed.length === 0
        ? "Screenshot refresh: the stored screenshots already match; nothing committed."
        : `Screenshot refresh: committed ${r.changed.length} image(s) in ${r.sha}.`,
    );
    say(`Before-and-after table: ${r.table}${r.note ? ` (${r.note})` : ""}.`);
  } catch (err) {
    if (!(err instanceof RefreshError)) throw err;
    process.stdout.write(`::error title=screenshot-refresh::${err.message}\n`);
    say(`Screenshot refresh: nothing pushed, ${err.message}.`);
    process.exitCode = 1;
  }
}

function mainFind() {
  try {
    const { headSha, runId } = findRun({ env: process.env, gh: ghCli });
    appendFileSync(process.env.GITHUB_OUTPUT, `head_sha=${headSha}\nrun_id=${runId ?? ""}\n`);
    process.stdout.write(
      runId
        ? `Images from screenshot run ${runId} on ${headSha}.\n`
        : `The screenshot check passed on ${headSha}: only the table is written.\n`,
    );
  } catch (err) {
    if (!(err instanceof RefreshError)) throw err;
    process.stdout.write(`::error title=screenshot-refresh::${err.message}\n`);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `Screenshot refresh: nothing pushed, ${err.message}.\n`,
      );
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
