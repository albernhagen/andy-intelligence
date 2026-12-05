#!/usr/bin/env node
// Sets each CodeQL SARIF file's category to `/language:<language>/`, where <language> is the name
// the caller passed in `languages` (e.g. javascript-typescript), so one job's languages upload as
// separate analyses under the categories the per-language jobs used (AI-555). codeql-action names
// each file after its own language id, which differs for aliases (javascript-typescript writes
// javascript.sarif), so the file is matched back to the input name. The trailing slash matches
// what the CodeQL CLI writes for --sarif-category. Usage: categorize.mjs <sarif-dir> <languages>
// (comma-separated). Fails when the folder has no SARIF file.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** CodeQL language aliases and the language id (SARIF file name) each resolves to. */
const ALIASES = {
  "javascript-typescript": "javascript",
  typescript: "javascript",
  "java-kotlin": "java",
  kotlin: "java",
  "c-cpp": "cpp",
  c: "cpp",
  "c++": "cpp",
};

/** The input language name whose id is `fileLanguage`; the id itself when none matches. */
export function inputName(fileLanguage, languages) {
  return languages.find((l) => (ALIASES[l] ?? l) === fileLanguage) ?? fileLanguage;
}

/** Returns the SARIF log with every run's automationDetails.id set for `language`. */
export function categorize(log, language) {
  const id = `/language:${language}/`;
  return { ...log, runs: (log.runs ?? []).map((run) => ({ ...run, automationDetails: { id } })) };
}

export function categorizeDir(dir, languages = []) {
  const files = readdirSync(dir).filter((f) => f.endsWith(".sarif"));
  if (files.length === 0) throw new Error(`no .sarif file in ${dir}`);
  for (const file of files) {
    const path = join(dir, file);
    const language = inputName(basename(file, ".sarif"), languages);
    writeFileSync(
      path,
      JSON.stringify(categorize(JSON.parse(readFileSync(path, "utf8")), language)),
    );
    console.log(`${file}: category /language:${language}/`);
  }
  return files;
}

if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))) {
  const languages = (process.argv[3] ?? "")
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  categorizeDir(process.argv[2] ?? ".", languages);
}
