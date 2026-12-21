#!/usr/bin/env node
// Screenshot report (AI-464, ADR-0176; AI-970, ADR-0370): shows a PR's changed screens, before
// and after, in a "Before and after" pull request artifact. Screenshots inform; they never fail a
// check. A PR's code never runs here. Its UI screenshots check (a pull_request run with a read-only
// token) renders the base and the PR and uploads the screens that differ as the
// `screenshot-changes` Actions artifact (scripts/screenshot-diff.mjs). This script runs in
// screenshot-report.yml, from the default branch's checkout, when that check finishes:
//   `find`     names the PR and the run (from RUN_ID, or the newest run on PR's head); the action
//              downloads the Actions artifact.
//   (default)  checks the files and publishes the `before-and-after` PR artifact tied to the PR's
//              head commit, images attached (`gh pr-artifact publish --attach`, the
//              github/gh-pr-artifact extension; at most 50 images per publish), then writes one
//              line linking to it between the markers in the PR description
//              (scripts/screenshot-table.mjs). With no Actions artifact from a passed check, it
//              deletes the PR artifact and the line. Nothing is pushed to any branch.
//
// Everything from the PR is untrusted: the images, the branch name, the description. Only regular
// `*.png` files with a safe name and a PNG signature are taken, within the caps below; nothing from
// the PR reaches a shell. The PR is found from the run's own head commit and branch as GitHub
// reports them, never from the Actions artifact.
//
// Env: GH_TOKEN, GH_REPO (owner/repo); `find`: RUN_ID or PR, SCREENSHOTS_WORKFLOW (file name);
// default: PR, RENDERED_SHA (the head `find` saw), IMAGES_DIR (the downloaded Actions artifact;
// empty: delete the PR artifact and the line). STORAGE_BRANCH, still set by the action, is ignored.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SAFE_NAME,
  attachedName,
  buildArtifact,
  buildLink,
  replaceSection,
} from "./screenshot-table.mjs";

/** Caps (ADR-0028): one report reads at most this much. */
export const MAX_IMAGES = 60;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** GitHub's limit on attachments in one artifact publish; screens past it are not shown. */
export const MAX_ATTACHMENTS = 50;
/** GitHub's limit on a PR description. */
const MAX_BODY_CHARS = 65536;
/** The PR artifact's name: one per PR, replaced on every publish. */
export const PR_ARTIFACT = "before-and-after";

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
 * The screens that fit in one publish, in name order: a changed screen takes two attachments, a
 * new one takes one, and the total stays within MAX_ATTACHMENTS.
 */
export function fitAttachments(screens) {
  const shown = [];
  let used = 0;
  for (const screen of [...screens].sort((a, b) => a.name.localeCompare(b.name))) {
    const cost = screen.isNew ? 1 : 2;
    if (used + cost > MAX_ATTACHMENTS) break;
    used += cost;
    shown.push(screen);
  }
  return shown;
}

/**
 * The `gh pr-artifact publish` arguments (github/gh-pr-artifact). Every value is checked before it
 * gets here and passed as its own argument, never through a shell.
 */
export function publishArgs({ repo, number, headSha, file, attachments }) {
  return [
    "pr-artifact",
    "publish",
    "--repo",
    repo,
    "--pr",
    String(number),
    "--name",
    PR_ARTIFACT,
    "--commit",
    headSha,
    "--file",
    file,
    ...attachments.flatMap((path) => ["--attach", path]),
  ];
}

/** The first line of a failed command's error output, short enough for a job log. */
const firstLine = (err) =>
  String(err?.stderr || err?.message || "")
    .split("\n")
    .find((l) => l.trim())
    ?.slice(0, 200) ?? "no output";

/**
 * Publishes the PR artifact: the screens' images are copied under their attached names into a
 * fresh folder beside the Markdown, then attached in one publish tied to the PR's head commit.
 */
function publish({ gh, repo, pull, imagesDir, shown, markdown }) {
  const stage = mkdtempSync(join(tmpdir(), "screenshot-report-"));
  try {
    const attachments = [];
    for (const { name, isNew } of shown) {
      for (const side of isNew ? ["after"] : ["before", "after"]) {
        const target = join(stage, attachedName(side, name));
        copyFileSync(join(imagesDir, side, name), target);
        attachments.push(target);
      }
    }
    const file = join(stage, `${PR_ARTIFACT}.md`);
    writeFileSync(file, markdown);
    try {
      gh(publishArgs({ repo, number: pull.number, headSha: pull.headSha, file, attachments }));
    } catch (err) {
      if (/unknown command/.test(firstLine(err))) {
        throw new ReportError("gh pr-artifact is not installed (extension github/gh-pr-artifact)");
      }
      throw new ReportError(`publishing the PR artifact failed: ${firstLine(err)}`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** Deletes the PR artifact by name; one that isn't there (HTTP 404) is fine. */
function deleteArtifact({ gh, repo, number }) {
  try {
    gh(["api", "-X", "DELETE", `repos/${repo}/pulls/${number}/artifacts/${PR_ARTIFACT}`]);
    return "deleted";
  } catch (err) {
    if (/HTTP 404/.test(firstLine(err))) return "none";
    throw new ReportError(`deleting the PR artifact failed: ${firstLine(err)}`);
  }
}

/**
 * The whole publish step. `gh(args, input?)` runs the GitHub CLI and returns its parsed JSON (or
 * its text); it throws when the command fails, with the CLI's error output on `stderr`.
 * @returns {{ screens: number, shown: number, artifact: "published" | "deleted" | "none", link: "updated" | "unchanged" | "removed" | "skipped", note?: string }}
 */
export function report({ env, gh }) {
  const repo = String(env.GH_REPO ?? "");
  const pr = String(env.PR ?? "");
  const renderedSha = String(env.RENDERED_SHA ?? "");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  if (!NUMBER.test(pr)) throw new ReportError("PR must be a number");
  if (!SHA.test(renderedSha)) throw new ReportError("RENDERED_SHA must be a full commit SHA");

  const screens = env.IMAGES_DIR ? pickScreens(String(env.IMAGES_DIR)) : [];
  const pull = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });

  let link = null;
  let artifact;
  const shown = fitAttachments(screens);
  if (shown.length > 0) {
    const cut = shown.length < screens.length;
    const markdown = buildArtifact({
      screens: shown,
      note: `CI rendered these screens differently on this PR (${renderedSha.slice(0, 7)}) than on its base. Information only: it fails no check.${cut ? ` Only the first ${shown.length} of ${screens.length} are shown.` : ""}`,
    });
    publish({ gh, repo, pull, imagesDir: String(env.IMAGES_DIR), shown, markdown });
    artifact = "published";
    const [owner, name] = repo.split("/");
    link = buildLink({ owner, repo: name, number: pull.number, count: screens.length });
  } else {
    artifact = deleteArtifact({ gh, repo, number: pull.number });
  }
  // The PR is read again: the description may have been edited while the artifact was published.
  const now = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  const body = replaceSection(now.body, link);
  const result = { screens: screens.length, shown: shown.length, artifact };
  if (body === now.body) return { ...result, link: "unchanged" };
  if (body.length > MAX_BODY_CHARS) {
    return { ...result, link: "skipped", note: "the PR description would pass GitHub's limit" };
  }
  gh(["api", "-X", "PATCH", `repos/${repo}/pulls/${pr}`, "--input", "-"], JSON.stringify({ body }));
  return { ...result, link: link ? "updated" : "removed" };
}

function ghCli(args, input) {
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
    ...(input === undefined ? {} : { input }),
  });
  if (!out.trim()) return null;
  try {
    return JSON.parse(out);
  } catch {
    return out;
  }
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
        ? `Screenshot report: no screen changed; PR artifact ${r.artifact}; description link ${r.link}.`
        : `Screenshot report: ${r.shown} of ${r.screens} changed screen(s) published in the ${PR_ARTIFACT} PR artifact; description link ${r.link}${r.note ? ` (${r.note})` : ""}.`,
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
