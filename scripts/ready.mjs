#!/usr/bin/env node
// `pnpm ready` (AI-440): every local check a PR needs, in one command, in CI's order
// (`platform/actions/ci-check`): lockfile sources, lint, context budget, typecheck, tests with the
// coverage floors, build. With `--body <file>` it also checks a PR description: the ticket link
// the release-note block (ADR-0121) and the required sections (AI-666), read by the
// release-note check's own parser.
//
// Every step runs even after one fails, so one run shows everything that is red; the summary
// names the steps to re-run. Steps run one at a time: the tests alone use every core.
//
// Usage: node scripts/ready.mjs [--body <file>] [--only <step,step>] [--base <ref>]
//   --body  a file holding the PR description; without it the `note` step is skipped
//   --only  run just these steps (ids below), e.g. `--only lint,test` after a fix
//   --base  the ref the context budget compares against (default origin/main when it exists)
// Exit 1 when a step fails, 2 on a bad argument.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseReleaseNote, prSectionProblems } from "../packages/domain/src/release-note.ts";

export const STEP_IDS = ["lockfile", "lint", "context", "typecheck", "test", "build", "note"];

const TICKET_LINK = /https:\/\/ai\.andybernhagen\.com\/p\/[^/\s)]+\/t\/[A-Z][A-Z0-9]{0,9}-\d+/;

/** Problems with a PR description: the ticket link, the release-note block, the sections. */
export function bodyProblems(body) {
  const problems = [];
  if (!TICKET_LINK.test(body)) {
    problems.push("No ticket link (https://ai.andybernhagen.com/p/<project>/t/<KEY>).");
  }
  return [...problems, ...parseReleaseNote(body).problems, ...prSectionProblems(body)];
}

/** @returns {{ body: string | null, only: string[] | null, base: string | null }} */
export function parseArgs(args) {
  const out = { body: null, only: null, base: null };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const value = args[i + 1];
    if (!["--body", "--only", "--base"].includes(arg)) throw new Error(`Unknown argument ${arg}`);
    if (value === undefined || value.startsWith("--")) throw new Error(`${arg} needs a value`);
    i++;
    if (arg === "--body") out.body = value;
    if (arg === "--base") out.base = value;
    if (arg === "--only") {
      out.only = value.split(",").filter(Boolean);
      const unknown = out.only.filter((id) => !STEP_IDS.includes(id));
      if (unknown.length > 0 || out.only.length === 0) {
        throw new Error(`--only takes ${STEP_IDS.join(", ")}; got ${value}`);
      }
    }
  }
  return out;
}

/**
 * The steps to run, in order. A step is `{ id, label, cmd }` (a command), `{ id, label, check }`
 * (in-process, returns problems) or `{ id, label, skip }` (why it doesn't run).
 * `base` is the context budget's base ref, or null for budgets only.
 */
export function plan({ body, only, base }) {
  const node = process.execPath;
  const steps = [
    { id: "lockfile", label: "Lockfile sources", cmd: [node, "scripts/lockfile-sources.mjs"] },
    { id: "lint", label: "Lint and format", cmd: ["pnpm", "lint"] },
    {
      id: "context",
      // The ratchet (AI-823) runs inside the context budget, against the same base.
      label: base ? `Context budget and ratchet (against ${base})` : "Context budget",
      cmd: [node, "scripts/context-budget.mjs", ...(base ? ["--base", base] : [])],
    },
    { id: "typecheck", label: "Typecheck", cmd: ["pnpm", "typecheck"] },
    { id: "test", label: "Tests with coverage floors", cmd: ["pnpm", "test", "--coverage"] },
    { id: "build", label: "Build", cmd: ["pnpm", "build"] },
    body
      ? {
          id: "note",
          label: `PR description (${body})`,
          check: () => bodyProblems(readFileSync(body, "utf8")),
        }
      : { id: "note", label: "PR description", skip: "no --body <file>" },
  ];
  return only ? steps.filter((s) => only.includes(s.id)) : steps;
}

/**
 * Runs each step and returns `{ id, label, status, seconds, detail }` per step; `status` is
 * `ok`, `failed` or `skipped`. `exec(cmd)` returns the command's exit code (null when it could
 * not start or was killed).
 */
export function run(steps, { exec, log, now = Date.now }) {
  return steps.map((step) => {
    if (step.skip) return { ...result(step, "skipped", 0), detail: step.skip };
    log(`\n▶ ${step.label}`);
    const started = now();
    let problems = [];
    if (step.cmd) {
      const code = exec(step.cmd);
      if (code !== 0) problems = [`${step.cmd.slice(1).join(" ")}: exit ${code ?? "none"}`];
    } else {
      try {
        problems = step.check();
      } catch (err) {
        problems = [err instanceof Error ? err.message : String(err)];
      }
    }
    for (const p of problems) log(`  - ${p}`);
    const status = problems.length === 0 ? "ok" : "failed";
    return result(step, status, Math.round((now() - started) / 1000));
  });
}

const result = (step, status, seconds) => ({ id: step.id, label: step.label, status, seconds });

/** The closing lines: one per step, then the verdict and how to re-run what failed. */
export function summary(results) {
  const mark = { ok: "✓", failed: "✗", skipped: "–" };
  const lines = results.map((r) => {
    const tail = r.status === "skipped" ? `skipped: ${r.detail}` : `${r.seconds}s`;
    return `${mark[r.status]} ${r.label} (${tail})`;
  });
  const failed = results.filter((r) => r.status === "failed").map((r) => r.id);
  if (failed.length === 0) return [...lines, "Ready."];
  return [
    ...lines,
    `Not ready: ${failed.length} failed. After a fix: pnpm ready --only ${failed.join(",")}`,
  ];
}

/** `origin/main` when this checkout has it, else null (the context step then checks budgets only). */
function defaultBase(cwd) {
  const found = spawnSync("git", ["rev-parse", "--verify", "--quiet", "origin/main"], { cwd });
  return found.status === 0 ? "origin/main" : null;
}

function main() {
  const cwd = join(dirname(fileURLToPath(import.meta.url)), "..");
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`ready: ${err.message}\n`);
    process.exitCode = 2;
    return;
  }
  const log = (line) => process.stdout.write(`${line}\n`);
  const exec = (cmd) => spawnSync(cmd[0], cmd.slice(1), { cwd, stdio: "inherit" }).status;
  const steps = plan({ ...options, base: options.base ?? defaultBase(cwd) });
  const results = run(steps, { exec, log });
  log(`\n${summary(results).join("\n")}`);
  process.exitCode = results.some((r) => r.status === "failed") ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
