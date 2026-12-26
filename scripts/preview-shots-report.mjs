#!/usr/bin/env node
// Preview-check screenshots as a pull request artifact (AI-1139; the publish path of ADR-0398).
// A preview-check task (claude-executor.yml's `preview` job) uploads its screenshots and a
// `check.json` (PR, checked head, captions; scripts/executor-preview-check.mjs --collect) as the
// `preview-shots` Actions artifact. The baseline's preview-shots.yml runs on that Agent run's
// completion, from the default branch, and this script publishes the screenshots as the PR's
// `preview-check` pull request artifact tied to the checked commit, with the images uploaded by
// the pinned `gh pr-artifact` extension. Publishing the same name again replaces the earlier one.
// It runs none of the PR's code. Screenshots inform; nothing here fails a check.
//
//   find     (env GH_REPO, RUN_ID) writes `run_id` to $GITHUB_OUTPUT when the run uploaded
//            `preview-shots`; else says why there is nothing to do.
//   (default) (env GH_REPO, IMAGES_DIR) checks check.json and the PNGs, checks the PR is open,
//            from this repo and still at the checked head, then publishes.
// Captions are model-written (the agent browsed the preview): escaped, never links or HTML.
import { appendFileSync, closeSync, copyFileSync, lstatSync, mkdtempSync, openSync } from "node:fs";
import { readSync, rmSync, writeFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ReportError, Skip, checkPull, ghArtifacts, ghCli } from "./screenshot-report.mjs";

/** The pull request artifact's name. */
export const ARTIFACT_NAME = "preview-check";
/** The Actions artifact the executor's preview job uploads. */
export const SHOTS_ARTIFACT = "preview-shots";
/** Caps: the executor's own (executor-preview-check.mjs), checked again here. */
export const MAX_SHOTS = 20;
export const MAX_SHOT_BYTES = 5 * 1024 * 1024;
const MAX_CHECK_BYTES = 64 * 1024;

const REPO = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const RUN = /^[1-9][0-9]{0,18}$/;
const SHA = /^[0-9a-f]{40}$/;
const SHOT_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ZWSP = "\u200b";

/**
 * Model-written text as one plain line, as packages/domain's `cell` makes it: no HTML, emphasis,
 * links, mentions or issue references (each broken with a zero-width space).
 */
export function plain(value, max = 300) {
  let text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > max) text = `${text.slice(0, max)}…`;
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([\\`*_[\]|~!#])/g, "\\$1")
    .replace(/([@#])(?=\w)/g, `$1${ZWSP}`)
    .replace(/:\/\//g, `:/${ZWSP}/`)
    .replace(/\bwww\./gi, (m) => `${m.slice(0, 3)}${ZWSP}.`);
}

/** Reads a file once, at most `max` bytes (no check-then-use). */
function readCapped(path, max) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(max + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    if (n > max) throw new ReportError(`${basename(path)} is over ${max} bytes`);
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** `check.json` from the artifact, checked: a PR number, a full head SHA and safe shot paths. */
export function readCheck(dir) {
  let data;
  try {
    data = JSON.parse(readCapped(join(dir, "check.json"), MAX_CHECK_BYTES).toString("utf8"));
  } catch (err) {
    if (err instanceof ReportError) throw err;
    throw new ReportError("the artifact has no readable check.json");
  }
  if (!Number.isInteger(data?.pr) || data.pr < 1) throw new ReportError("check.json has no PR");
  if (!SHA.test(String(data.headSha))) throw new ReportError("check.json has no head commit");
  const shots = Array.isArray(data.shots) ? data.shots : [];
  if (shots.length === 0) throw new Skip("the check named no screenshots");
  if (shots.length > MAX_SHOTS) throw new ReportError(`more than ${MAX_SHOTS} screenshots`);
  checkPaths(shots);
  return { pr: data.pr, headSha: data.headSha, shots };
}

/** Each shot's path is safe (no `..`, the executor's path shape) and named once. */
function checkPaths(shots) {
  const seen = new Set();
  for (const s of shots) {
    if (
      typeof s?.path !== "string" ||
      !SHOT_PATH.test(s.path) ||
      s.path.split("/").includes("..")
    ) {
      throw new ReportError(
        `not a safe screenshot path: ${JSON.stringify(String(s?.path).slice(0, 80))}`,
      );
    }
    if (seen.has(s.path)) throw new ReportError(`screenshot named twice: ${s.path}`);
    seen.add(s.path);
  }
}

/** Checks each screenshot is a regular PNG under the cap; returns the image's staged name. */
function checkImage(dir, path, index) {
  const full = join(dir, path);
  const stat = lstatSync(full, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new ReportError(`missing or not a regular file: ${path}`);
  if (stat.size > MAX_SHOT_BYTES) throw new ReportError(`${path} is over ${MAX_SHOT_BYTES} bytes`);
  const head = readCapped(full, MAX_SHOT_BYTES).subarray(0, 8);
  if (!head.equals(PNG_SIGNATURE)) throw new ReportError(`not a PNG: ${path}`);
  return `${String(index + 1).padStart(2, "0")}-${basename(path)}`;
}

/** The artifact's Markdown: one section per screenshot, its ticket, criterion and caption. */
export function buildBody({ pr, headSha, shots }) {
  const lines = [
    "# Preview check screenshots",
    "",
    `The preview check of PR #${pr} at \`${headSha.slice(0, 7)}\` took these. Captions are model-written. The results are in the PR description's Preview check table.`,
  ];
  for (const s of shots) {
    const heading = [plain(s.ticket, 40), plain(s.criterion)].filter(Boolean).join(": ");
    lines.push("", `## ${heading || "Screenshot"}`, "", plain(s.caption) || "(no caption)");
    lines.push("", `![screenshot](${s.staged})`);
  }
  return `${lines.join("\n")}\n`;
}

/** `find`: the run's id when it uploaded `preview-shots`, else Skip. */
export function findShots({ env, gh }) {
  const repo = String(env.GH_REPO ?? "");
  const runId = String(env.RUN_ID ?? "");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  if (!RUN.test(runId)) throw new ReportError("RUN_ID must be a number");
  const listed = gh([
    "api",
    `repos/${repo}/actions/runs/${runId}/artifacts?name=${SHOTS_ARTIFACT}`,
  ]);
  const found = (Array.isArray(listed?.artifacts) ? listed.artifacts : []).some(
    (a) => a?.name === SHOTS_ARTIFACT && a.expired !== true,
  );
  if (!found) throw new Skip("the run uploaded no preview-check screenshots");
  return { runId };
}

/**
 * Publishes the screenshots as the PR's `preview-check` artifact on the checked head. Skips a
 * PR that is closed, from a fork or moved on (its newer head gets its own check). A publish
 * GitHub refuses is a warning.
 * @returns {{ pr: number, shots: number, artifact: number | null, warning?: string }}
 */
export function publishShots({ env, gh, artifacts }) {
  const repo = String(env.GH_REPO ?? "");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  const dir = String(env.IMAGES_DIR ?? "");
  if (!dir) throw new ReportError("IMAGES_DIR is not set");
  const check = readCheck(dir);
  const shots = check.shots.map((s, i) => ({ ...s, staged: checkImage(dir, s.path, i) }));
  const pull = checkPull(gh(["api", `repos/${repo}/pulls/${check.pr}`]), {
    repo,
    renderedSha: check.headSha,
  });
  const stage = mkdtempSync(join(tmpdir(), "preview-shots-"));
  try {
    for (const s of shots) copyFileSync(join(dir, s.path), join(stage, s.staged));
    writeFileSync(join(stage, "report.md"), buildBody({ ...check, shots }));
    try {
      const artifact = artifacts.publish({
        repo,
        pr: pull.number,
        dir: stage,
        file: "report.md",
        commit: check.headSha,
        attach: shots.map((s) => s.staged),
        name: ARTIFACT_NAME,
      });
      return { pr: pull.number, shots: shots.length, artifact };
    } catch (err) {
      const why = String(err?.stderr || err?.message || err).slice(0, 300);
      return { pr: pull.number, shots: shots.length, artifact: null, warning: why };
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const say = (line) => {
  process.stdout.write(`${line}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
};

function main() {
  try {
    if (process.argv[2] === "find") {
      const { runId } = findShots({ env: process.env, gh: ghCli });
      appendFileSync(process.env.GITHUB_OUTPUT, `run_id=${runId}\n`);
      return say(`Run ${runId} uploaded preview-check screenshots.`);
    }
    const r = publishShots({ env: process.env, gh: ghCli, artifacts: ghArtifacts() });
    if (r.warning) {
      process.stdout.write(`::warning title=preview-shots::not published: ${r.warning}\n`);
      return say(`Preview-check screenshots for PR #${r.pr}: not published (${r.warning}).`);
    }
    say(`Preview-check screenshots for PR #${r.pr}: ${r.shots} in artifact ${r.artifact}.`);
  } catch (err) {
    if (err instanceof Skip)
      return say(`Preview-check screenshots: nothing to do, ${err.message}.`);
    if (!(err instanceof ReportError)) throw err;
    process.stdout.write(`::error title=preview-shots::${err.message}\n`);
    say(`Preview-check screenshots: nothing published, ${err.message}.`);
    process.exitCode = 1;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
