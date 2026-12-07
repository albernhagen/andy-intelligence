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
  // Keyed by place and title, so the count holds whether the report lists each repeat under one
  // spec (Playwright today) or as its own spec.
  const byTest = new Map();
  let runs = 0;
  let failedRuns = 0;
  let unrun = 0;
  for (const spec of specs(report.suites)) {
    const where = `${spec.file ?? "?"}:${spec.line ?? "?"}`;
    const key = `${where} ${spec.title}`;
    const row = byTest.get(key) ?? { title: spec.title, where, failed: 0, of: 0 };
    for (const t of spec.tests ?? []) {
      const results = t.results ?? [];
      // A test the run never reached (the time cap, an interrupt) has no result or an
      // interrupted one; a test.skip has a skipped result and is left out.
      if (results.length === 0 || results.some((r) => r.status === "interrupted")) {
        unrun += 1;
        continue;
      }
      if (t.status === "skipped") continue;
      row.of += 1;
      runs += 1;
      if (FAILED.has(t.status)) {
        row.failed += 1;
        failedRuns += 1;
      }
    }
    byTest.set(key, row);
  }
  const rows = [...byTest.values()].filter((r) => r.failed);
  const errors = report.errors ?? [];
  const ms = report.stats?.duration ?? 0;
  const took = `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
  const lines = [`### e2e stress in \`${dir}\``, ""];
  if (failedRuns > 0) {
    lines.push(
      `**Not deterministic:** ${failedRuns} of ${runs} test runs failed, retries 0 (${took}).`,
    );
  } else if (runs === 0 || unrun > 0 || errors.length > 0) {
    // No verdict from a run that ran nothing or stopped early: it proves nothing either way.
    lines.push(
      `**Incomplete:** ${runs} test runs passed, ${unrun} never ran${errors.length ? ", with run errors" : ""}; no verdict (${took}).`,
    );
  } else {
    lines.push(`**Deterministic:** ${runs} of ${runs} test runs passed, retries 0 (${took}).`);
  }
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
  return String(text).replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s+/g, " ").trim();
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
