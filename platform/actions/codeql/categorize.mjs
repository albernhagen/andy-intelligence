#!/usr/bin/env node
// Sets each CodeQL SARIF file's category to `/language:<language>/`, from its file name
// (<language>.sarif, as codeql-action analyze writes them), so one job's languages upload as
// separate analyses under the categories the per-language jobs used (AI-555). Usage:
// categorize.mjs <sarif-dir>. Fails when the folder has no SARIF file.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** Returns the SARIF log with every run's automationDetails.id set for `language`. */
export function categorize(log, language) {
  const id = `/language:${language}/`;
  return { ...log, runs: (log.runs ?? []).map((run) => ({ ...run, automationDetails: { id } })) };
}

export function categorizeDir(dir) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".sarif"));
  if (files.length === 0) throw new Error(`no .sarif file in ${dir}`);
  for (const file of files) {
    const path = join(dir, file);
    const language = basename(file, ".sarif");
    writeFileSync(
      path,
      JSON.stringify(categorize(JSON.parse(readFileSync(path, "utf8")), language)),
    );
    console.log(`${file}: category /language:${language}/`);
  }
  return files;
}

if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))) {
  categorizeDir(process.argv[2] ?? ".");
}
