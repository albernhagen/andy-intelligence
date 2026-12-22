#!/usr/bin/env node
// Lint named files only (AI-983): the last part of the root `lint:changed` script, which
// changed-checks.mjs runs in place of the full `lint` when an agent task changed a few files.
// ESLint for the files it lints, Prettier for every file it knows; deleted files are skipped.
// The whole-repo parts of `lint` (knip, generated files) run before it in `lint:changed`.
// CLI: `node scripts/lint-files.mjs <file>...`. Exit 0 only when both pass.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ESLINT = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/** The commands to run for `files` that exist: ESLint for code, then Prettier for all. */
export function commands(files) {
  const out = [];
  const code = files.filter((f) => ESLINT.test(f));
  if (code.length > 0)
    out.push(["eslint", "--no-warn-ignored", "--no-error-on-unmatched-pattern", ...code]);
  if (files.length > 0) out.push(["prettier", "--check", "--ignore-unknown", ...files]);
  return out;
}

export function main(argv, run = spawnSync, exists = existsSync) {
  // A name that starts with `-` would read as an option: `./` keeps it a file.
  const files = argv
    .filter((f) => f !== "--" && exists(f))
    .map((f) => (f.startsWith("-") ? `./${f}` : f));
  let failed = 0;
  for (const [bin, ...args] of commands(files)) {
    process.stdout.write(`${bin} (${files.length} files)\n`);
    const res = run(bin, args, { stdio: "inherit" });
    if (res.status !== 0) failed = res.status ?? 1;
  }
  return failed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
