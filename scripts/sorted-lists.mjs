#!/usr/bin/env node
// Sorted lists (AI-1210): the shared lists most tickets add one line to stay sorted, so two PRs
// that each add an entry touch different lines instead of both appending at the end. Runs in
// `pnpm lint` (every list) and, through `lint-files.mjs`, in `lint:changed` (only the lists in the
// files it is given). It reports; it never rewrites a file.
//
// `scripts/sorted-lists.json` names each list: its `file`, a `list` name for messages, an optional
// `after` (text on the line that opens the list; without it the list is the whole file) and a
// `kind`, which says what an entry line looks like and what it is sorted by:
// - `spread`: `...name,` sorted by name;
// - `key`: `key: value` or `"key": value` sorted by key (later lines of a multi-line value are
//   deeper, so they are skipped);
// - `export-from`: `export { a as b } from "./path";` sorted by module path.
// Entries are the matching lines at the list's indent (the first entry's); the list ends at the
// first line indented less. Keys compare lowercased, character by character.
// Fails when an entry is out of order, or when a configured file or list is gone or has no
// entries, so the config never silently stops checking.
// CLI: `node scripts/sorted-lists.mjs [file...]`: no files checks every list; files check only
// the lists in those files (all of them when the config itself is named).
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CONFIG = "scripts/sorted-lists.json";

const ENTRY = {
  spread: /^\.\.\.([\w$]+),/,
  key: /^(?:"([^"]+)"|([\w$]+)):/,
  "export-from": /^export \{[^}]*\} from "([^"]+)";/,
};

const indentOf = (line) => line.length - line.trimStart().length;

/** An entry line's sort key, or null when `text` (the line without its indent) is not one. */
function keyOf(kind, text) {
  const match = ENTRY[kind].exec(text);
  return match ? (match[1] ?? match[2]) : null;
}

/**
 * Problems in one list, one line each. Pure: `text` is the file's content, null when it is missing.
 * @param {{ file: string, list: string, after?: string, kind: string }} spec
 * @param {string | null} text
 */
export function listProblems(spec, text) {
  const where = `${spec.file}: ${spec.list}`;
  if (!ENTRY[spec.kind]) return [`${where}: unknown kind "${spec.kind}" in ${CONFIG}.`];
  if (text === null) return [`${spec.file}: file not found; fix or remove its lists in ${CONFIG}.`];
  const lines = text.split("\n");
  let start = 0;
  if (spec.after !== undefined) {
    const at = lines.findIndex((line) => line.includes(spec.after));
    if (at === -1)
      return [`${where}: list not found (no line has "${spec.after}"); fix ${CONFIG}.`];
    start = at + 1;
  }
  const first = lines.findIndex((line, i) => i >= start && keyOf(spec.kind, line.trim()) !== null);
  if (first === -1) return [`${where}: list has no entries; fix ${CONFIG}.`];
  const indent = indentOf(lines[first]);
  const problems = [];
  let previous = null;
  for (let i = first; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === "") continue;
    if (indentOf(line) < indent) break;
    if (indentOf(line) !== indent) continue;
    const key = keyOf(spec.kind, line.trim());
    if (key === null) continue;
    if (previous !== null && key.toLowerCase() < previous.toLowerCase()) {
      problems.push(
        `${spec.file}:${i + 1}: "${key}" in ${spec.list} is out of order: it belongs before "${previous}". Keep the list sorted.`,
      );
    }
    previous = key;
  }
  return problems;
}

/**
 * Problems in the configured lists. `files` limits the check to lists in those files (null: all);
 * naming the config itself checks every list.
 * @param {{ lists: { file: string, list: string, after?: string, kind: string }[] }} config
 * @param {(path: string) => string | null} read
 * @param {string[] | null} files
 */
export function sortedListProblems(config, read, files = null) {
  const named = files && new Set(files.map((f) => f.replace(/^\.\//, "")));
  const all = !named || named.has(CONFIG);
  return config.lists
    .filter((spec) => all || named.has(spec.file))
    .flatMap((spec) => listProblems(spec, read(spec.file)));
}

function readOrNull(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/** Runs the check from the repo root; prints problems and returns the exit code. */
export function main(files = null, read = readOrNull, log = (line) => process.stderr.write(line)) {
  const text = read(CONFIG);
  const problems =
    text === null
      ? [`${CONFIG}: file not found.`]
      : sortedListProblems(JSON.parse(text), read, files);
  for (const problem of problems) log(`sorted-lists: ${problem}\n`);
  return problems.length > 0 ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter((f) => f !== "--");
  process.exitCode = main(args.length > 0 ? args : null);
}
