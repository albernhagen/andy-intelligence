#!/usr/bin/env node
// Screenshot report (AI-464, ADR-0176; AI-970, ADR-0391): shows a PR's changed screens, before and
// after, as the PR's "Before and after" pull request artifact (a GitHub preview: a document on the
// PR's Artifacts tab, tied to a commit). Screenshots inform; they never fail a check. A PR's code
// never runs here. Its UI screenshots check (a pull_request run with a read-only token) renders the
// base and the PR and uploads the screens that differ as the `screenshot-changes` Actions artifact
// (scripts/screenshot-diff.mjs). This script runs in screenshot-report.yml, from the default
// branch's checkout, when that check finishes:
//   `find`     names the PR and the run (from RUN_ID, or the newest run on PR's head); the action
//              downloads the Actions artifact.
//   (default)  checks the files, publishes them inline in one HTML pull request artifact tied to
//              the PR's head commit (scripts/screenshot-table.mjs) and writes one line linking to
//              it between the markers in the PR description. With no Actions artifact from a
//              passed check, it deletes the pull request artifact and the line.
//
// Everything from the PR is untrusted: the images, the branch name, the description. Only regular
// `*.png` files with a safe name and a PNG signature are taken, within the caps below; nothing from
// the PR reaches a shell, and nothing is pushed to any branch. The PR is found from the run's own
// head commit and branch as GitHub reports them, never from the Actions artifact.
//
// Env: GH_TOKEN, GH_REPO (owner/repo); `find`: RUN_ID or PR, SCREENSHOTS_WORKFLOW (file name);
// default: PR, RENDERED_SHA (the head `find` saw), IMAGES_DIR (the downloaded Actions artifact;
// empty: delete the pull request artifact and the line). STORAGE_BRANCH, still set by the action,
// is ignored: the `screenshots` branch is no longer written (ADR-0391).
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SAFE_NAME, TITLE, buildLink, buildPage, replaceSection } from "./screenshot-table.mjs";

/** Caps (ADR-0028): one report reads at most this much. */
export const MAX_IMAGES = 60;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/**
 * The HTML pull request artifact holds at most this much (images inline as base64). GitHub
 * documents no limit; the Actions probe (docs/runbooks/pr-artifact-probe.md) measures it.
 */
export const MAX_ARTIFACT_BYTES = 20 * 1024 * 1024;
/** GitHub's limit on a PR description. */
const MAX_BODY_CHARS = 65536;
/** The pull request artifact's name: one per PR, replaced on each push. */
export const ARTIFACT_NAME = "before-and-after";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const NUMBER = /^[1-9][0-9]{0,8}$/;
const RUN = /^[1-9][0-9]{0,18}$/;
const WORKFLOW_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/;
/** The artifact platform/actions/ui-screenshots uploads when screens changed on a PR. */
export const ARTIFACT = "screenshot-changes";

/** A problem that fails the run with a message for the job log; nothing was written. */
export class ReportError extends Error {}
/** A normal reason to do nothing (the PR moved on, a fork): the run passes. */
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
 * The screens' image files, read once and checked again (size, PNG signature), sorted by name,
 * up to MAX_ARTIFACT_BYTES of base64 in all. The rest are left out and counted.
 * @returns {{ shown: { name: string, before: Buffer | null, after: Buffer }[], left: number }}
 */
export function loadScreens(imagesDir, screens) {
  const read = (side, name) => {
    const data = readFileSync(join(imagesDir, side, name));
    if (data.length > MAX_IMAGE_BYTES || !data.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw new ReportError(`${JSON.stringify(name)} changed after it was checked`);
    }
    return data;
  };
  const sorted = [...screens].sort((a, b) => a.name.localeCompare(b.name));
  const shown = [];
  let bytes = 0;
  for (const { name, isNew } of sorted) {
    const before = isNew ? null : read("before", name);
    const after = read("after", name);
    // base64 is 4 bytes per 3 (per image), plus the row's markup.
    const base64 = (png) => Math.ceil((png?.length ?? 0) / 3) * 4;
    bytes += base64(before) + base64(after) + 1024;
    if (bytes > MAX_ARTIFACT_BYTES) break;
    shown.push({ name, before, after });
  }
  if (sorted.length > 0 && shown.length === 0) {
    throw new ReportError(`the first screen alone passes the ${MAX_ARTIFACT_BYTES} byte cap`);
  }
  return { shown, left: sorted.length - shown.length };
}

/**
 * The REST body of `PUT .../pulls/{n}/artifacts/{name}` (a GitHub preview, spike AI-969): an HTML
 * artifact tied to the head commit. Field names follow the spike's notes; the Actions probe in
 * docs/runbooks/pr-artifact-probe.md confirms them before this is relied on.
 */
export function artifactPayload({ html, headSha }) {
  return { type: "embedded_html", title: TITLE, body: html, commit_oid: headSha };
}

/** True when `gh` failed because GitHub answered 404 (nothing to delete). */
const notFound = (err) => /HTTP 404/.test(`${err?.message ?? ""}\n${err?.stderr ?? ""}`);

/** The link to the artifact: the URL GitHub returned when it is this PR's, else the tab's path. */
export function artifactUrl(published, repo, number) {
  const prefix = `https://github.com/${repo}/pull/${number}/`;
  const url = String(published?.html_url ?? "");
  return url.startsWith(prefix) && /^[A-Za-z0-9._~/?=&%#-]*$/.test(url.slice(prefix.length))
    ? url
    : `${prefix}artifacts`;
}

/** Publishes the artifact; returns the description's link section. */
function publish({ gh, path, repo, pull, count, shown, left, renderedSha }) {
  const shortSha = renderedSha.slice(0, 7);
  const note = [
    `CI rendered these screens differently on this PR (${shortSha}) than on its base. Information only: it fails no check.`,
    count >= MAX_IMAGES ? `Only the first ${MAX_IMAGES} are listed.` : "",
    left > 0 ? `${left} more did not fit the artifact's size cap.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const html = buildPage({ screens: shown, note });
  const published = gh(
    ["api", "-X", "PUT", path, "--input", "-"],
    JSON.stringify(artifactPayload({ html, headSha: pull.headSha })),
  );
  return buildLink({ url: artifactUrl(published, repo, pull.number), screens: count, shortSha });
}

/** Deletes the artifact (none there is fine); returns no section, so the link line goes. */
function remove(gh, path) {
  try {
    gh(["api", "-X", "DELETE", path]);
  } catch (err) {
    if (!notFound(err)) throw err;
  }
  return null;
}

/**
 * The whole publish step. `gh(args, input?)` calls the GitHub API and returns parsed JSON.
 * With changed screens: publishes the "Before and after" pull request artifact, tied to the PR's
 * head commit, and writes one line linking to it in the PR description. With none: deletes the
 * artifact and the line. Nothing is pushed to any branch.
 * @returns {{ screens: number, shown: number, artifact: "published" | "deleted", link: "updated" | "unchanged" | "removed" | "skipped", note?: string }}
 */
export function report({ env, gh }) {
  const repo = String(env.GH_REPO ?? "");
  const pr = String(env.PR ?? "");
  const renderedSha = String(env.RENDERED_SHA ?? "");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  if (!NUMBER.test(pr)) throw new ReportError("PR must be a number");
  if (!SHA.test(renderedSha)) throw new ReportError("RENDERED_SHA must be a full commit SHA");

  const imagesDir = String(env.IMAGES_DIR ?? "");
  const screens = imagesDir ? pickScreens(imagesDir) : [];
  const { shown, left } = loadScreens(imagesDir, screens);
  const pull = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  const path = `repos/${repo}/pulls/${pull.number}/artifacts/${ARTIFACT_NAME}`;

  const section =
    screens.length > 0
      ? publish({ gh, path, repo, pull, count: screens.length, shown, left, renderedSha })
      : remove(gh, path);
  const artifact = section ? "published" : "deleted";
  // The PR is read again: the description may have been edited while the artifact was published.
  const now = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  const body = replaceSection(now.body, section);
  const result = { screens: screens.length, shown: shown.length, artifact };
  if (body === now.body) return { ...result, link: "unchanged" };
  if (body.length > MAX_BODY_CHARS) {
    return { ...result, link: "skipped", note: "the PR description would pass GitHub's limit" };
  }
  gh(["api", "-X", "PATCH", `repos/${repo}/pulls/${pr}`, "--input", "-"], JSON.stringify({ body }));
  return { ...result, link: section ? "updated" : "removed" };
}

function ghCli(args, input) {
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    // stderr is kept so a failure's message holds GitHub's answer (a 404 is read from it).
    stdio: ["pipe", "pipe", "pipe"],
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
        ? `Screenshot report: no screen changed; artifact ${r.artifact}, description link ${r.link}.`
        : `Screenshot report: ${r.screens} changed screen(s), ${r.shown} shown; artifact ${r.artifact}, description link ${r.link}${r.note ? ` (${r.note})` : ""}.`,
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
