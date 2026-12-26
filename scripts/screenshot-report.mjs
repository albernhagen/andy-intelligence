#!/usr/bin/env node
// Screenshot report (AI-464, ADR-0176; AI-970, ADR-0398): shows a PR's changed screens, before and
// after, as a pull request artifact named `before-and-after`. Screenshots inform; they never fail
// a check. A PR's code never runs here. Its UI screenshots check (a pull_request run with a
// read-only token) renders the base and the PR and uploads the screens that differ as the
// `screenshot-changes` Actions artifact (scripts/screenshot-diff.mjs). This script runs in
// screenshot-report.yml, from the default branch's checkout, when that check finishes:
//   `find`     names the PR and the run (from RUN_ID, or the newest run on PR's head); the action
//              downloads the Actions artifact.
//   (default)  checks the files, publishes the before-and-after table as a pull request artifact
//              tied to the rendered commit (`gh pr-artifact publish --attach` uploads the images to
//              GitHub's attachment storage) and writes one line pointing to it between the markers
//              in the PR description (scripts/screenshot-table.mjs). With no Actions artifact from
//              a passed check, it deletes the pull request artifact the line names and the line.
//              A publish or delete GitHub refuses is a warning: the run passes.
//
// Everything from the PR is untrusted: the images, the branch name, the description. Only regular
// `*.png` files with a safe name and a PNG signature are taken, within the caps below; nothing from
// the PR reaches a shell. The PR is found from the run's own head commit and branch as GitHub
// reports them, never from the artifact.
//
// Env: GH_TOKEN, GH_REPO (owner/repo); `find`: RUN_ID or PR, SCREENSHOTS_WORKFLOW (file name);
// default: PR, RENDERED_SHA (the head `find` saw), IMAGES_DIR (the downloaded artifact; empty:
// delete the report), RUN_URL (this run, linked when a publish fails).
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
  artifactNumberIn,
  buildFailure,
  buildLink,
  buildReport,
  replaceSection,
  stagedName,
} from "./screenshot-table.mjs";

/** Caps (ADR-0028): one report reads at most this much. */
export const MAX_IMAGES = 60;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** GitHub's limit on a PR description. */
const MAX_BODY_CHARS = 65536;
/**
 * Screens one artifact shows: `gh pr-artifact publish` takes at most 50 attachments, two per
 * changed screen (AI-970 probe). Past it, the first ones by name are shown with a note.
 */
export const MAX_SCREENS = 25;
/** The description edit is tried this often (GitHub answers 503 at times). */
const MAX_EDIT_TRIES = 3;
/** The pull request artifact's name. */
export const REPORT_NAME = "before-and-after";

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

/** Copies the screens' images flat into `dir` under their staged names; returns those names. */
export function stageImages({ imagesDir, screens, dir }) {
  const staged = [];
  for (const { name, isNew } of screens) {
    for (const side of isNew ? ["after"] : ["before", "after"]) {
      copyFileSync(join(imagesDir, side, name), join(dir, stagedName(side, name)));
      staged.push(stagedName(side, name));
    }
  }
  return staged;
}

/**
 * The whole publish step. `gh(args, input?)` calls the GitHub API and returns parsed JSON.
 * `artifacts.publish({ repo, pr, dir, file, commit, attach })` publishes `dir/file` as the
 * `before-and-after` artifact with the staged images and returns its number;
 * `artifacts.remove({ repo, pr, number })` deletes one ("deleted", "missing", or "not ours" when
 * that number is not a `before-and-after` artifact the job's own bot made: the description, which
 * holds the number, is the PR author's to edit). Both throw when GitHub refuses; that is a warning
 * in the result, never a failed run.
 * The description edit is retried; if it still fails, the artifact just published is deleted,
 * since no line would name it.
 * @returns {{ screens: number, artifact: number | null, link: "updated" | "unchanged" | "removed" | "skipped", warning?: string, note?: string }}
 */
export function report({ env, gh, artifacts }) {
  const repo = String(env.GH_REPO ?? "");
  const pr = String(env.PR ?? "");
  const renderedSha = String(env.RENDERED_SHA ?? "");
  if (!REPO.test(repo)) throw new ReportError("GH_REPO must be owner/repo");
  if (!NUMBER.test(pr)) throw new ReportError("PR must be a number");
  if (!SHA.test(renderedSha)) throw new ReportError("RENDERED_SHA must be a full commit SHA");

  const screens = env.IMAGES_DIR ? pickScreens(String(env.IMAGES_DIR)) : [];
  const pull = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  const [owner, name] = repo.split("/");
  const previous = artifactNumberIn(pull.body);

  let artifact = null;
  let next = null;
  let warning;
  if (screens.length > 0) {
    const shown = screens.slice(0, MAX_SCREENS);
    const more = screens.length - shown.length;
    const dir = mkdtempSync(join(tmpdir(), "screenshot-report-"));
    try {
      const attach = stageImages({ imagesDir: String(env.IMAGES_DIR), screens: shown, dir });
      const note = `CI rendered these screens differently on PR #${pull.number} (${renderedSha.slice(0, 7)}) than on its base. Information only: it fails no check.${more > 0 ? ` ${more} more changed screen(s) are not shown: one report holds at most ${MAX_SCREENS}.` : ""}`;
      writeFileSync(join(dir, "report.md"), buildReport({ screens: shown, note }));
      artifact = artifacts.publish({
        repo,
        pr: pull.number,
        dir,
        file: "report.md",
        commit: renderedSha,
        attach,
      });
      next = buildLink({
        owner,
        repo: name,
        pr: pull.number,
        sha: renderedSha,
        number: artifact,
        count: screens.length,
      });
    } catch (err) {
      if (err instanceof ReportError || err instanceof Skip) throw err;
      warning = `the before-and-after artifact was not published: ${String(err?.message ?? err).slice(0, 300)}`;
      next = buildFailure({ sha: renderedSha, runUrl: env.RUN_URL, number: previous });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } else if (previous !== null) {
    try {
      if (artifacts.remove({ repo, pr: pull.number, number: previous }) === "not ours") {
        warning = `artifact ${previous} is not this report's before-and-after; left in place`;
      }
    } catch (err) {
      warning = `artifact ${previous} was not deleted: ${String(err?.message ?? err).slice(0, 300)}`;
      // The line keeps its number, so the next run can try the delete again.
      next = undefined;
    }
  }
  // The PR is read again: the description may have been edited while the images were published.
  const now = checkPull(gh(["api", `repos/${repo}/pulls/${pr}`]), { repo, renderedSha });
  const body = next === undefined ? now.body : replaceSection(now.body, next);
  const result = { screens: screens.length, artifact, ...(warning ? { warning } : {}) };
  if (body === now.body) return { ...result, link: "unchanged" };
  if (body.length > MAX_BODY_CHARS) {
    return { ...result, link: "skipped", note: "the PR description would pass GitHub's limit" };
  }
  for (let attempt = 1; ; attempt++) {
    try {
      gh(
        ["api", "-X", "PATCH", `repos/${repo}/pulls/${pr}`, "--input", "-"],
        JSON.stringify({ body }),
      );
      return { ...result, link: next ? "updated" : "removed" };
    } catch (err) {
      if (attempt < MAX_EDIT_TRIES) continue;
      // The number lives only in the description: an artifact it can't name would be orphaned.
      let undone = "";
      if (artifact !== null) {
        try {
          artifacts.remove({ repo, pr: pull.number, number: artifact });
          undone = `; artifact ${artifact} deleted so none is left that no line names`;
        } catch {
          undone = `; artifact ${artifact} could not be deleted either`;
        }
      }
      const why = String(err?.message ?? err).slice(0, 200);
      return {
        ...result,
        link: "skipped",
        warning: `the PR description could not be edited (${why})${undone}`,
      };
    }
  }
}

export function ghCli(args, input) {
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  return out.trim() ? JSON.parse(out) : null;
}

/** Whether a pull request artifact is one this report published. */
export function isOurReport(found) {
  return found?.name === REPORT_NAME && found?.creator?.login === "github-actions[bot]";
}

/** The pull request artifact calls, through the pinned `gh pr-artifact` extension and the API. */
export const ghArtifacts = (run = execFileSync) => ({
  publish({ repo, pr, dir, file, commit, attach, name = REPORT_NAME }) {
    const out = run(
      "gh",
      [
        "pr-artifact",
        "publish",
        String(pr),
        `${file}#${name}`,
        "--repo",
        repo,
        "--commit",
        commit,
        ...attach.flatMap((f) => ["--attach", f]),
      ],
      { cwd: dir, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    // One line per artifact: "created|updated <TAB> number <TAB> name <TAB> file <TAB> error".
    const match = /^(?:created|updated)\t(\d{1,9})\t/m.exec(out);
    if (!match) throw new Error(`unexpected publish output: ${out.slice(0, 200)}`);
    return Number(match[1]);
  },
  remove({ repo, pr, number }) {
    const path = `repos/${repo}/pulls/${pr}/artifacts/${number}`;
    try {
      const found = JSON.parse(
        run("gh", ["api", path], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
      );
      if (!isOurReport(found)) return "not ours";
      run("gh", ["api", "-X", "DELETE", path], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return "deleted";
    } catch (err) {
      // Deleting by number was probed live (AI-970): 204, and 404 once it is gone.
      if (/HTTP 404/.test(String(err?.stderr ?? ""))) return "missing";
      throw new Error(String(err?.stderr ?? err?.message ?? err).trim(), { cause: err });
    }
  },
});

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
    const r = report({ env: process.env, gh: ghCli, artifacts: ghArtifacts() });
    if (r.warning) {
      process.stdout.write(`::warning title=screenshot-report::${r.warning}\n`);
      say(`Screenshot report: ${r.warning}.`);
    }
    say(
      r.screens === 0
        ? `Screenshot report: no screen changed; description link ${r.link}.`
        : `Screenshot report: ${r.screens} changed screen(s)${r.artifact ? ` in artifact ${r.artifact}` : ""}; description link ${r.link}${r.note ? ` (${r.note})` : ""}.`,
    );
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
