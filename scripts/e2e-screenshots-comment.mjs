#!/usr/bin/env node
// Links an e2e run's screenshots from its PR (AI-1421, ADR-0699). The baseline's `e2e` action
// uploads the images a PR's Playwright run saved as the `e2e-screenshots` Actions artifact
// (`e2e-screenshots-<shard>` when sharded). The managed e2e-screenshots.yml runs when that run
// completes, from the default branch, and this script posts one comment on the PR, or edits the
// one it posted before: how many images, their names and the artifact's link.
//
// It holds a write token and runs none of the PR's code. The PR wrote the artifact, so it is data:
// the zip is only listed, never extracted, and each file name is cut to plain characters.
// Env: GH_REPO, RUN_ID, GH_TOKEN (for gh).
import { execFileSync } from "node:child_process";
import { appendFileSync, closeSync, mkdtempSync, openSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ReportError, Skip, checkPull, ghCli, isSafeBranch } from "./screenshot-report.mjs";

export const MARKER = "<!-- e2e-screenshots -->";
export const WORKFLOW_PATH = ".github/workflows/e2e.yml";
/** Names listed in the comment; the rest are counted. */
export const MAX_NAMES = 50;
const MAX_NAME_CHARS = 160;
/** Artifacts read per run (one per shard), and the largest one downloaded to list its names. */
const MAX_ARTIFACTS = 20;
export const MAX_ARTIFACT_BYTES = 1024 * 1024 * 1024;
/** Pages of 100 comments searched for the earlier one. */
const MAX_COMMENT_PAGES = 10;

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const RUN = /^[1-9][0-9]{0,18}$/;
const SHA = /^[0-9a-f]{40}$/;
const ARTIFACT = /^e2e-screenshots(-[1-9][0-9]{0,2})?$/;
const IMAGE = /\.(png|jpe?g|webp)$/i;

/** The images in a list of zip entries, sorted; the HTML report's own copies are left out. */
export function imagesIn(names) {
  return names.filter((n) => IMAGE.test(n) && !n.split("/").includes("playwright-report")).sort();
}

/**
 * A PR-written file name as a code span: only plain characters stay, so it can't close the span or
 * hold a link, a mention or HTML.
 */
export function nameSpan(name) {
  const plain = name.replace(/[^A-Za-z0-9 ._/()+=,-]/g, "?");
  return `\`${plain.length > MAX_NAME_CHARS ? `${plain.slice(0, MAX_NAME_CHARS)}...` : plain}\``;
}

/** The comment: `artifacts` each `{ name, url, images }`. */
export function buildComment({ headSha, artifacts }) {
  const names = [...new Set(artifacts.flatMap((a) => a.images))].sort();
  const count = names.length === 1 ? "1 screenshot" : `${names.length} screenshots`;
  const links = artifacts.map((a) => `[${a.name}](${a.url})`).join(", ");
  const rest = names.length - MAX_NAMES;
  return [
    MARKER,
    `**E2E screenshots:** the e2e run on \`${headSha.slice(0, 7)}\` saved ${count}. Download: ${links} (kept 14 days). GitHub can't show an artifact's images here.`,
    "",
    "<details><summary>Files</summary>",
    "",
    ...names.slice(0, MAX_NAMES).map((n) => `- ${nameSpan(n)}`),
    ...(rest > 0 ? [`- and ${rest} more`] : []),
    "",
    "</details>",
    "",
  ].join("\n");
}

/** The run, when it is a completed pull_request run of this repo's own e2e workflow. */
function readRun({ repo, runId, gh }) {
  const run = gh(["api", `repos/${repo}/actions/runs/${runId}`]);
  const ownBranch =
    String(run?.head_repository?.full_name ?? "").toLowerCase() === repo.toLowerCase();
  const path = String(run?.path ?? "").split("@")[0];
  if (run?.event !== "pull_request" || !ownBranch || path !== WORKFLOW_PATH) {
    throw new Skip("not a pull request run of this repo's e2e check");
  }
  if (!isSafeBranch(run.head_branch) || !SHA.test(String(run.head_sha))) {
    throw new Skip("the run's branch name has characters this does not look up");
  }
  return run;
}

/** The open PR whose head is the run's commit. */
function readPull({ repo, run, gh }) {
  const head = `${repo.split("/")[0]}:${encodeURIComponent(run.head_branch)}`;
  const open = gh(["api", `repos/${repo}/pulls?state=open&head=${head}&per_page=20`]);
  const matches = (Array.isArray(open) ? open : []).filter((p) => p?.head?.sha === run.head_sha);
  if (matches.length === 0) throw new Skip("no open PR has the run's commit as its head");
  if (matches.length > 1) throw new Skip("more than one open PR has this branch");
  return checkPull(matches[0], { repo, renderedSha: run.head_sha });
}

/** The run's screenshot artifacts, the newest of each name (a re-run uploads the name again). */
function readArtifacts({ repo, runId, gh }) {
  const listed = gh(["api", `repos/${repo}/actions/runs/${runId}/artifacts?per_page=100`]);
  const newest = new Map();
  for (const a of Array.isArray(listed?.artifacts) ? listed.artifacts : []) {
    if (!ARTIFACT.test(String(a?.name)) || a.expired === true || !Number.isInteger(a.id)) continue;
    if ((newest.get(a.name)?.id ?? 0) < a.id) newest.set(a.name, a);
  }
  return [...newest.values()]
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }))
    .slice(0, MAX_ARTIFACTS);
}

/** This script's earlier comment on the PR, or null. Only the job's own bot's counts. */
function findComment({ repo, pr, gh }) {
  for (let page = 1; page <= MAX_COMMENT_PAGES; page++) {
    const batch = gh(["api", `repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`]);
    const list = Array.isArray(batch) ? batch : [];
    const found = list.find(
      (c) => c?.user?.login === "github-actions[bot]" && String(c.body).startsWith(MARKER),
    );
    if (found) return found;
    if (list.length < 100) return null;
  }
  return null;
}

/**
 * The whole step. `gh(args, input?)` calls the GitHub API; `listZip(repo, artifactId)` returns the
 * names inside an artifact. Throws Skip when there is nothing to post.
 * @returns {{ pr: number, images: number, comment: "posted" | "updated" }}
 */
export function comment({ env, gh, listZip }) {
  const repo = String(env.GH_REPO ?? "");
  const runId = String(env.RUN_ID ?? "");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  if (!RUN.test(runId)) throw new ReportError("RUN_ID must be a number");
  const run = readRun({ repo, runId, gh });
  const uploaded = readArtifacts({ repo, runId, gh });
  if (uploaded.length === 0) throw new Skip("the run uploaded no screenshots");
  const pull = readPull({ repo, run, gh });
  if (uploaded.some((a) => !(a.size_in_bytes <= MAX_ARTIFACT_BYTES))) {
    throw new Skip(`an artifact is over ${MAX_ARTIFACT_BYTES} bytes, too large to list`);
  }
  const artifacts = uploaded
    .map((a) => ({
      name: a.name,
      url: `https://github.com/${repo}/actions/runs/${runId}/artifacts/${a.id}`,
      images: imagesIn(listZip(repo, a.id)),
    }))
    .filter((a) => a.images.length > 0);
  if (artifacts.length === 0) throw new Skip("the run's artifact holds no screenshots");

  const body = JSON.stringify({ body: buildComment({ headSha: run.head_sha, artifacts }) });
  const images = new Set(artifacts.flatMap((a) => a.images)).size;
  const earlier = findComment({ repo, pr: pull.number, gh });
  if (earlier) {
    const path = `repos/${repo}/issues/comments/${earlier.id}`;
    gh(["api", "-X", "PATCH", path, "--input", "-"], body);
    return { pr: pull.number, images, comment: "updated" };
  }
  gh(["api", "-X", "POST", `repos/${repo}/issues/${pull.number}/comments`, "--input", "-"], body);
  return { pr: pull.number, images, comment: "posted" };
}

/** Downloads an artifact's zip and lists its entries (`unzip -Z1`); nothing is extracted. */
export function listArtifactZip(repo, id, run = execFileSync) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-screenshots-"));
  try {
    const zip = join(dir, "artifact.zip");
    const fd = openSync(zip, "w");
    try {
      run("gh", ["api", `repos/${repo}/actions/artifacts/${id}/zip`], {
        stdio: ["ignore", fd, "inherit"],
      });
    } finally {
      closeSync(fd);
    }
    const out = run("unzip", ["-Z1", zip], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    return out.split("\n").filter(Boolean);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const say = (line) => {
  process.stdout.write(`${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

function main() {
  try {
    const r = comment({ env: process.env, gh: ghCli, listZip: listArtifactZip });
    say(`E2E screenshots: ${r.images} listed on PR #${r.pr}, comment ${r.comment}.`);
  } catch (err) {
    if (err instanceof Skip) return say(`E2E screenshots: nothing to post, ${err.message}.`);
    if (!(err instanceof ReportError)) throw err;
    process.stdout.write(`::error title=e2e-screenshots::${err.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
