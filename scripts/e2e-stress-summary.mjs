#!/usr/bin/env node
// e2e stress summary (AI-600): turns a Playwright JSON report from a stress run (every test run
// N times, retries 0) into a short markdown summary for the job page: how many runs passed, and
// each test that failed in any repeat, with how many of its repeats failed. A test that fails in
// only some repeats is non-deterministic: the stress run exists to find those.
//
// Usage: node scripts/e2e-stress-summary.mjs <report.json> <dir> >> "$GITHUB_STEP_SUMMARY"
// Always exits 0: the Playwright run's own exit code decides the job.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Every spec in a report's suite tree, flattened. */
function specs(suites = []) {
  return suites.flatMap((s) => [...(s.specs ?? []), ...specs(s.suites)]);
}

const FAILED = new Set(["unexpected", "flaky"]);

/**
 * Pure: a parsed Playwright JSON report (or null when there is none) to markdown.
 * @param {any} report
 * @param {string} dir the folder that holds the Playwright config
 */
export function summarize(report, dir) {
  if (!report) {
    return `### e2e stress in \`${dir}\`\n\nNo report: the run stopped before Playwright wrote one (see the job log).\n`;
  }
  const rows = [];
  let runs = 0;
  let failedRuns = 0;
  for (const spec of specs(report.suites)) {
    const tests = (spec.tests ?? []).filter((t) => t.status !== "skipped");
    const failed = tests.filter((t) => FAILED.has(t.status)).length;
    runs += tests.length;
    failedRuns += failed;
    if (failed) {
      const where = `${spec.file ?? "?"}:${spec.line ?? "?"}`;
      rows.push({ title: spec.title, where, failed, of: tests.length });
    }
  }
  const ms = report.stats?.duration ?? 0;
  const took = `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
  const lines = [`### e2e stress in \`${dir}\``, ""];
  lines.push(
    failedRuns === 0 && rows.length === 0
      ? `**Deterministic:** ${runs} of ${runs} test runs passed, retries 0 (${took}).`
      : `**Not deterministic:** ${failedRuns} of ${runs} test runs failed, retries 0 (${took}).`,
  );
  if (rows.length) {
    rows.sort((a, b) => b.failed - a.failed || a.where.localeCompare(b.where));
    lines.push("", "| Test | Where | Failed repeats |", "| --- | --- | --- |");
    for (const r of rows) {
      lines.push(`| ${cell(r.title)} | \`${cell(r.where)}\` | ${r.failed} of ${r.of} |`);
    }
    lines.push(
      "",
      "A test that fails in only some repeats depends on timing or order: make it wait on app state (apps/web/e2e/settle.ts), never retry it.",
    );
  }
  const errors = report.errors ?? [];
  if (errors.length) {
    lines.push("", "Run errors (e.g. the time cap):");
    for (const e of errors.slice(0, 5)) {
      lines.push(`- ${cell(String(e.message ?? "").split("\n")[0]).slice(0, 200)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

/** Keeps a value inside one markdown table cell. */
function cell(text) {
  return String(text).replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [file, dir = "."] = process.argv.slice(2);
  let report = null;
  try {
    report = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    // No report, or a cut-off one: say so.
  }
  process.stdout.write(summarize(report, dir));
}
