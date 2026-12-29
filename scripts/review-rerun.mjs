#!/usr/bin/env node
// Re-review after a description fix (AI-1240, ADR-0648). A PR description edit starts no review, so
// a review that failed on the PR's text stayed failed until the next push. When the description
// changes, `adversarial-review-rerun.yml` asks this whether to re-run the failed review job on the
// same head. A re-run replaces the failed check run (the merge check reads the latest run of each
// job), and `agent-review-prepare` reads the description live, so the re-run judges the new text.
//
// Re-run only when all hold:
//   1. the PR head hasn't moved since the edit (a push starts its own review);
//   2. this role's sticky comment is a completed failing verdict on that head (a reviewed-sha
//      marker for it and a ❌ heading that isn't "not reviewed");
//   3. no run of the check is queued or running on that head;
//   4. the newest failed run is a GitHub Actions job of the review workflow on that head, whose run
//      is completed and has been attempted fewer than MAX_ATTEMPTS times (the spend cap, ADR-0191).
// Anything else re-runs nothing, and the failed check stays failed. This never passes a check.
//
// Env: COMMENT_FILE (this role's sticky comment), HEAD_SHA (the edit's head), LIVE_HEAD_SHA (the
// PR's head now), CHECKS_FILE (the check-runs API's `check_runs` for this check name on the head,
// filter=latest), RUNS_DIR (`<run id>.json` per workflow run those checks name, as `gh api actions/runs/<id>`),
// WORKFLOW_PATH (e.g. .github/workflows/adversarial-review.yml).
// Prints `rerun=true` + `run-id=<id>`, or `rerun=false` + `reason=…`, for $GITHUB_OUTPUT.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { reviewedSha } from "./review-carry.mjs";

/** Re-runs of one review run allowed in all (the first run counts as attempt 1). */
export const MAX_ATTEMPTS = 3;

/** Whether `body` is a completed failing verdict on `sha`. */
export function failedVerdict(body, sha) {
  if (!body || reviewedSha(body) !== sha) return false;
  if (/^### ❌ .*: not reviewed/m.test(body)) return false;
  return /^### ❌ /m.test(body);
}

/** The GitHub Actions run id in a job's check-run details URL, or null. */
export function runIdOf(check, repository) {
  const url = check?.details_url ?? check?.html_url ?? "";
  const m = new RegExp(
    `^https://github\\.com/${repository.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/actions/runs/(\\d+)/job/(\\d+)`,
  ).exec(url);
  return m && m[2] === String(check.id) ? m[1] : null;
}

/** Why the failed check's workflow run may not be re-run, or null when it may. */
function runProblem(run, runId, headSha, workflowPath) {
  if (!run || String(run.id) !== runId) return "the failed check's workflow run can't be read";
  if (run.path !== workflowPath) return `the failed check's run is not ${workflowPath}`;
  if (run.head_sha !== headSha) return "the failed check's run is on another commit";
  if (run.status !== "completed") return "the review run is still busy";
  const attempts = run.run_attempt ?? 1;
  if (attempts >= MAX_ATTEMPTS) {
    return `the review already ran ${attempts} times on this head; push a change instead`;
  }
  return null;
}

/**
 * The decision. `checks` are the check-runs API's entries for this check name on the head;
 * `runOf(runId)` returns that workflow run's API object, or null.
 */
export function decideRerun({
  comment,
  headSha,
  liveHeadSha,
  checks,
  runOf,
  workflowPath,
  repository,
}) {
  const no = (reason) => ({ rerun: false, reason });
  if (!/^[0-9a-f]{40}$/.test(headSha ?? "")) return no("no head commit");
  if (liveHeadSha !== headSha)
    return no("the PR head moved since the edit; its push starts a review");
  if (!failedVerdict(comment, headSha)) return no("the last review of this head didn't fail");
  const mine = (checks ?? []).filter(
    (c) => c.app?.slug === "github-actions" && c.head_sha === headSha,
  );
  if (mine.some((c) => c.status !== "completed"))
    return no("a review is already running on this head");
  const failed = mine.filter((c) => c.conclusion === "failure").sort((a, b) => b.id - a.id)[0];
  if (!failed) return no("no failed review check on this head");
  const runId = runIdOf(failed, repository);
  if (!runId) return no("the failed check is not a job of a workflow run in this repository");
  const why = runProblem(runOf(runId), runId, headSha, workflowPath);
  if (why) return no(why);
  return { rerun: true, runId };
}

function main() {
  const read = (p) => (p && existsSync(p) ? readFileSync(p, "utf8") : "");
  const json = (p) => {
    const text = read(p);
    return text ? JSON.parse(text) : null;
  };
  const decision = decideRerun({
    comment: read(process.env.COMMENT_FILE),
    headSha: process.env.HEAD_SHA,
    liveHeadSha: process.env.LIVE_HEAD_SHA,
    checks: json(process.env.CHECKS_FILE) ?? [],
    runOf: (id) => (/^\d+$/.test(id) ? json(join(process.env.RUNS_DIR ?? "", `${id}.json`)) : null),
    workflowPath: process.env.WORKFLOW_PATH,
    repository: process.env.GITHUB_REPOSITORY ?? "",
  });
  process.stdout.write(
    decision.rerun
      ? `rerun=true\nrun-id=${decision.runId}\n`
      : `rerun=false\nreason=${decision.reason.replace(/\n/g, " ")}\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
