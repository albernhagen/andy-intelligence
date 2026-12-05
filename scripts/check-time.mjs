#!/usr/bin/env node
// Slow-check warning (AI-513). Every PR check should take a few minutes (Andy, Dec 3). An hourly
// sweep (AI-554) reads the watched workflows' runs that finished in the last WINDOW_MINUTES and,
// for each whose jobs ran past the budget, adds a neutral `slow check: <workflow>` check run on the
// run's commit naming them, once per commit. It never fails anything, an API error included: a slow
// job is a warning to fix, not a gate. (It used to run from `workflow_run`, which put one more
// check run on main's newest commit for every finished PR workflow.)
//
// Runs on a schedule with the job's own token (`checks: write`, `actions: read`) and only reads
// run and job names and times through the API: none of a PR's code runs here (.github/AGENTS.md).
//
// Env: GH_TOKEN, GH_REPO (owner/repo), WORKFLOWS (one workflow name per line), BUDGET_MINUTES
// (default 5), WINDOW_MINUTES (default 75: an hourly schedule's runs overlap, and a commit that
// already has its `slow check` run is skipped).
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_BUDGET_MINUTES = 5;
export const DEFAULT_WINDOW_MINUTES = 75;
const MAX_RUNS = 300; // per workflow and sweep (ADR-0028): far past an hour's runs of one workflow
const CREATED_MARGIN_MINUTES = 60; // longer than any watched job's timeout
const MAX_PAGES = 5; // 500 jobs: far past any workflow's matrix

/** The budget in minutes from the repo variable's text: a whole number 1 to 120, else the default. */
export function budgetOf(text) {
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 120 ? n : DEFAULT_BUDGET_MINUTES;
}

/** Text safe inside a Markdown table cell and a check run title: one line, no pipes or backticks. */
export function plain(text) {
  return (
    String(text ?? "")
      .replace(/[\r\n|`<>[\]]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120) || "(unnamed)"
  );
}

/** The jobs that ran longer than `budgetMinutes`, slowest first, as `{ name, minutes, url }`. */
export function slowJobs(jobs, budgetMinutes) {
  const out = [];
  for (const job of jobs) {
    if (job.conclusion === "skipped" || !job.started_at || !job.completed_at) continue;
    const ms = Date.parse(job.completed_at) - Date.parse(job.started_at);
    if (!Number.isFinite(ms) || ms <= budgetMinutes * 60_000) continue;
    out.push({ name: plain(job.name), minutes: Math.round(ms / 6_000) / 10, url: job.html_url });
  }
  return out.sort((a, b) => b.minutes - a.minutes);
}

/** The check run's title and summary for `slow` jobs of `workflow`. */
export function reportOf(workflow, slow, budgetMinutes) {
  const name = plain(workflow);
  const title = `${slow.length} job(s) took over ${budgetMinutes} min`;
  const rows = slow.map(
    (j) => `| ${j.url?.startsWith("https://") ? `[${j.name}](${j.url})` : j.name} | ${j.minutes} |`,
  );
  const summary = [
    `Every PR check should take a few minutes (budget ${budgetMinutes} min). In **${name}**:`,
    "",
    "| Job | Minutes |",
    "| --- | --- |",
    ...rows,
    "",
    "This never fails the PR. Make the job faster (shard it, cache, or run less on a PR), or raise",
    "the budget with the repo variable `CHECK_TIME_BUDGET_MINUTES`.",
  ].join("\n");
  return { name: `slow check: ${name}`.slice(0, 120), title, summary };
}

/** Every job of the run's latest attempt. */
export function jobsOf({ gh, repo, runId }) {
  const jobs = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = gh(["api", `repos/${repo}/actions/runs/${runId}/jobs?per_page=100&page=${page}`]);
    jobs.push(...(res?.jobs ?? []));
    if ((res?.jobs ?? []).length < 100) break;
  }
  return jobs;
}

/** Checks one run; adds the check run when a job was slow. Returns what it found. */
export function check({ gh, repo, runId, sha, workflow, budget }) {
  if (!/^\d+$/.test(String(runId ?? ""))) throw new Error("run id is not a number");
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("head sha is not a commit");
  const slow = slowJobs(jobsOf({ gh, repo, runId }), budget);
  if (slow.length === 0) return { budget, slow };
  const report = reportOf(workflow, slow, budget);
  gh(
    ["api", "-X", "POST", `repos/${repo}/check-runs`, "--input", "-"],
    JSON.stringify({
      name: report.name,
      head_sha: sha,
      status: "completed",
      conclusion: "neutral",
      output: { title: report.title, summary: report.summary },
    }),
  );
  return { budget, slow, report };
}

/**
 * The watched workflows' runs from this repo that finished at or after `since`, listed per
 * workflow so other workflows' runs never use up the cap. A run is listed by when it was created,
 * so the listing reaches back CREATED_MARGIN_MINUTES further (no watched job runs longer); what
 * counts is when it finished (`updated_at`). Returns the runs and the workflows that hit the cap.
 */
export function finishedRuns({ gh, repo, workflows, since }) {
  const wanted = new Set(workflows);
  const ids = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = gh(["api", `repos/${repo}/actions/workflows?per_page=100&page=${page}`]);
    const batch = res?.workflows ?? [];
    for (const w of batch) if (wanted.has(w.name)) ids.push(w.id);
    if (batch.length < 100) break;
  }
  const createdSince = isoMinute(Date.parse(since) - CREATED_MARGIN_MINUTES * 60_000);
  const runs = [];
  const capped = [];
  for (const id of ids) {
    let page = 1;
    for (; page * 100 <= MAX_RUNS; page++) {
      const res = gh([
        "api",
        `repos/${repo}/actions/workflows/${id}/runs?status=completed&created=%3E%3D${createdSince}&per_page=100&page=${page}`,
      ]);
      const batch = res?.workflow_runs ?? [];
      for (const r of batch) {
        if (r.head_repository?.full_name !== repo) continue; // forks: no write here
        if (r.conclusion === "cancelled" || r.conclusion === "skipped") continue;
        if (!(Date.parse(r.updated_at) >= Date.parse(since))) continue;
        runs.push(r);
      }
      if (batch.length < 100) break;
    }
    if (page * 100 > MAX_RUNS) capped.push(id);
  }
  return { runs, capped };
}

/** Whether the whole run took longer than the budget (else none of its jobs can have). */
export function couldBeSlow(r, budgetMinutes) {
  const ms = Date.parse(r.updated_at) - Date.parse(r.run_started_at ?? r.created_at);
  return !Number.isFinite(ms) || ms > budgetMinutes * 60_000;
}

const isoMinute = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, "Z");

/** Whether the commit already has this workflow's `slow check` run. */
export function alreadyFlagged({ gh, repo, sha, workflow }) {
  const name = encodeURIComponent(reportOf(workflow, [], 0).name);
  const res = gh(["api", `repos/${repo}/commits/${sha}/check-runs?check_name=${name}&per_page=1`]);
  return (res?.total_count ?? 0) > 0;
}

/** The sweep: every slow run in the window gets its check run. Returns what it found. */
export function sweep({ env, gh, now = Date.now() }) {
  const repo = env.GH_REPO;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("GH_REPO is not owner/repo");
  const workflows = String(env.WORKFLOWS ?? "")
    .split("\n")
    .map((w) => w.trim())
    .filter(Boolean);
  const budget = budgetOf(env.BUDGET_MINUTES);
  const n = Number(env.WINDOW_MINUTES);
  const window = Number.isInteger(n) && n >= 1 && n <= 1440 ? n : DEFAULT_WINDOW_MINUTES;
  const since = isoMinute(now - window * 60_000);
  const found = [];
  const { runs, capped } = finishedRuns({ gh, repo, workflows, since });
  for (const r of runs) {
    if (!couldBeSlow(r, budget)) continue;
    if (alreadyFlagged({ gh, repo, sha: r.head_sha, workflow: r.name })) continue;
    const result = check({ gh, repo, runId: r.id, sha: r.head_sha, workflow: r.name, budget });
    if (result.report) found.push({ workflow: plain(r.name), ...result });
  }
  return { budget, found, capped };
}

function ghCli(args, input) {
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  return out.trim() ? JSON.parse(out) : null;
}

/**
 * Runs the sweep and reports to `out` (a line writer). Never fails: an API error (e.g. a GitHub
 * outage) becomes a warning naming it.
 */
export function run({ env, gh, out, now }) {
  let result;
  try {
    result = sweep({ env, gh, now });
  } catch (err) {
    const why = plain(String(err?.message ?? err).split("\n")[0]);
    out(`::warning title=slow check::Couldn't check job times: ${why}`);
    return { error: why };
  }
  const { budget, found, capped = [] } = result;
  if (capped.length)
    out(
      `::warning title=slow check::Read only the newest ${MAX_RUNS} runs of ${capped.length} workflow(s) (ids ${capped.join(", ")}); older slow runs in the window weren't checked.`,
    );
  if (found.length === 0) out(`Every finished run's jobs took at most ${budget} min.`);
  for (const f of found) {
    out(
      `::warning title=slow check::${f.report.title} in ${f.workflow}: ${f.slow.map((j) => `${j.name} ${j.minutes} min`).join(", ")}`,
    );
  }
  return result;
}

function main() {
  const r = run({ env: process.env, gh: ghCli, out: (l) => process.stdout.write(`${l}\n`) });
  if (process.env.GITHUB_STEP_SUMMARY && r.found?.length) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `${r.found.map((f) => f.report.summary).join("\n\n")}\n`,
    );
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
