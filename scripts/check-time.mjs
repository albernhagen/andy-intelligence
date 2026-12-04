#!/usr/bin/env node
// Slow-check warning (AI-513). Every PR check should take a few minutes (Andy, Dec 3). When a
// watched workflow's run finishes, this reads how long each of its jobs took and, when any ran past
// the budget, adds a neutral `slow check: <workflow>` check run on the run's commit naming them.
// It never fails anything, an API error included: a slow job is a warning to fix, not a gate.
//
// Runs from `workflow_run` with the job's own token (`checks: write`, `actions: read`) and only
// reads job names and times through the API: none of the PR's code runs here (.github/AGENTS.md).
//
// Env: GH_TOKEN, GH_REPO (owner/repo), RUN_ID, HEAD_SHA, WORKFLOW_NAME, BUDGET_MINUTES (default 5).
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const DEFAULT_BUDGET_MINUTES = 5;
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
export function check({ env, gh }) {
  const repo = env.GH_REPO;
  const runId = env.RUN_ID;
  const sha = env.HEAD_SHA;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("GH_REPO is not owner/repo");
  if (!/^\d+$/.test(runId ?? "")) throw new Error("RUN_ID is not a number");
  if (!/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("HEAD_SHA is not a commit");
  const budget = budgetOf(env.BUDGET_MINUTES);
  const slow = slowJobs(jobsOf({ gh, repo, runId }), budget);
  if (slow.length === 0) return { budget, slow };
  const report = reportOf(env.WORKFLOW_NAME, slow, budget);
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

function ghCli(args, input) {
  const out = execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    ...(input === undefined ? {} : { input }),
  });
  return out.trim() ? JSON.parse(out) : null;
}

/**
 * Runs `check` and reports to `out` (a line writer). Never fails: an API error (e.g. a read-only
 * token on a Dependabot PR's run, or a GitHub outage) becomes a warning naming it.
 */
export function run({ env, gh, out }) {
  const workflow = plain(env.WORKFLOW_NAME);
  let result;
  try {
    result = check({ env, gh });
  } catch (err) {
    const why = plain(String(err?.message ?? err).split("\n")[0]);
    out(`::warning title=slow check::Couldn't check job times for ${workflow}: ${why}`);
    return { error: why };
  }
  const { budget, slow, report } = result;
  out(
    report
      ? `::warning title=slow check::${report.title} in ${workflow}: ${slow.map((j) => `${j.name} ${j.minutes} min`).join(", ")}`
      : `Every job of ${workflow} finished within ${budget} min.`,
  );
  return result;
}

function main() {
  const r = run({ env: process.env, gh: ghCli, out: (l) => process.stdout.write(`${l}\n`) });
  if (process.env.GITHUB_STEP_SUMMARY && r.report) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${r.report.summary}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
