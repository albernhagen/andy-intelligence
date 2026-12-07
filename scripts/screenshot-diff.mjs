#!/usr/bin/env node
// Which screens a PR renders differently (AI-464, ADR-0176). The UI screenshots check renders the
// PR's base, then runs the PR with those renders as the stored images and
// `--update-snapshots=changed`: Playwright rewrites an image only when it differs by its own
// comparison, and writes one that is new. This script compares the two folders byte for byte and
// copies each changed or new screen to `<out>/before/` (the base's render; absent for a new
// screen) and `<out>/after/`, which the check uploads as the `screenshot-changes` artifact for
// the screenshot report (scripts/screenshot-report.mjs). It informs and never fails a check.
//
// Usage: node scripts/screenshot-diff.mjs <base-dir> <head-dir> <out-dir>
// A screen the PR removes is not listed: its base render is still in the head folder.
// Main caches its renders even when its own check fails (AI-611) and then leaves the marker file
// `INCOMPLETE` in them: a screen missing there may be one a failed spec never reached, not a new
// one, so it is left out instead of shown as new.
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SAFE_NAME } from "./screenshot-table.mjs";

/** At most this many screens are copied (ADR-0028); the rest are counted. */
export const MAX_SCREENS = 60;
/** Main's renders hold this file when main's own check failed (AI-611). */
export const INCOMPLETE = "INCOMPLETE";

const read = (path) => {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
};

/**
 * Copies changed and new screens into `outDir`.
 * @returns {{ screens: { name: string, isNew: boolean }[], more: number }} `more`: past the cap
 */
export function diffScreens({ baseDir, headDir, outDir }) {
  const complete = read(join(baseDir, INCOMPLETE)) === null;
  const names = readdirSync(headDir)
    .filter((n) => SAFE_NAME.test(n))
    .sort();
  const screens = [];
  let more = 0;
  for (const name of names) {
    const head = read(join(headDir, name));
    if (head === null) continue;
    const base = read(join(baseDir, name));
    if (base !== null && base.equals(head)) continue;
    if (base === null && !complete) continue;
    if (screens.length >= MAX_SCREENS) {
      more++;
      continue;
    }
    if (base !== null) {
      mkdirSync(join(outDir, "before"), { recursive: true });
      copyFileSync(join(baseDir, name), join(outDir, "before", name));
    }
    mkdirSync(join(outDir, "after"), { recursive: true });
    copyFileSync(join(headDir, name), join(outDir, "after", name));
    screens.push({ name, isNew: base === null });
  }
  return { screens, more };
}

/** The job summary: what changed, as a list. */
export function summaryOf({ screens, more }) {
  if (screens.length === 0) return "Screenshots: no screen renders differently from the base.";
  return [
    `Screenshots: ${screens.length + more} screen(s) render differently from the base. This is information, not a failure; the PR description gets the before-and-after table.`,
    "",
    ...screens.map((s) => `- \`${s.name}\`${s.isNew ? " (new)" : ""}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join("\n");
}

function main([baseDir, headDir, outDir]) {
  if (!baseDir || !headDir || !outDir) {
    process.stderr.write("usage: screenshot-diff.mjs <base-dir> <head-dir> <out-dir>\n");
    process.exitCode = 2;
    return;
  }
  const result = diffScreens({ baseDir, headDir, outDir });
  const summary = summaryOf(result);
  process.stdout.write(`${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `count=${result.screens.length}\n`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
