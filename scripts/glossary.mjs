#!/usr/bin/env node
// Glossary (AI-728): one file per term, so two PRs that add or rename terms never edit the same
// lines. No page is committed (a committed page would conflict again, as AI-141 found for the
// features list); this prints it on demand, and `glossaryBans` feeds the ESLint `glossary/terms`
// rule from the same files. Copied into every managed repo (platform file).
//
// Layout, under the glossary folder (`docs/glossary/`, or `docs/architecture/glossary/` here):
//   README.md                  the page's title and intro: `# <title>`, then any text
//   <section>/README.md        one section: frontmatter `order` (number), optional `column` (the
//                              first column's heading, default "Term"); `# <section title>`, then
//                              any intro text
//   <section>/<term>.md        one term: frontmatter `term` (required), optional `order` (number;
//                              terms sort by order, then name), and any number of
//                              `banned: <regex> => <word to use>` lines (`=> …` defaults to the
//                              term); the body is the meaning, one paragraph
//
// Usage: node scripts/glossary.mjs [glossary-dir]. Prints the page; exit 1 when a file is
// malformed, a banned pattern isn't a valid regex, or two files name the same term.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Where a repo keeps its glossary folder, first match wins. */
export const GLOSSARY_DIRS = ["docs/glossary", "docs/architecture/glossary"];

/** The glossary folder under `repoDir`; throws when there is none. */
export function findGlossaryDir(repoDir = ".") {
  for (const d of GLOSSARY_DIRS) {
    const path = join(repoDir, d);
    try {
      readdirSync(path);
      return path;
    } catch {
      // not there (or not a folder): try the next
    }
  }
  throw new Error(`no glossary folder (${GLOSSARY_DIRS.join(" or ")})`);
}

/**
 * Splits a file into its frontmatter lines (`key: value`, a key may repeat) and its body.
 * @returns {{ fields: [string, string][], body: string }}
 */
export function splitFile(text) {
  const src = text.replace(/\r\n/g, "\n");
  const block = src.match(/^---\n(?:([\s\S]*?)\n)?---(?:\n|$)/);
  const fields = [];
  for (const line of block ? (block[1] ?? "").split("\n") : []) {
    if (!line.trim()) continue;
    const at = line.indexOf(":");
    if (at <= 0) throw new Error(`frontmatter line "${line}" is not "key: value"`);
    fields.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  return { fields, body: (block ? src.slice(block[0].length) : src).trim() };
}

const one = (fields, key) => fields.find(([k]) => k === key)?.[1];

function orderOf(fields) {
  const raw = one(fields, "order");
  if (raw === undefined) return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`order "${raw}" is not a number`);
  return n;
}

/** @returns {{ term: string, order: number, meaning: string, banned: { banned: string, use: string }[] }} */
export function parseTerm(text) {
  const { fields, body } = splitFile(text);
  const term = one(fields, "term");
  if (!term) throw new Error("needs a `term:` frontmatter line");
  if (!body) throw new Error("needs a meaning (the text after the frontmatter)");
  const banned = fields
    .filter(([k]) => k === "banned")
    .map(([, v]) => {
      const at = v.lastIndexOf("=>");
      const pattern = (at === -1 ? v : v.slice(0, at)).trim();
      const use = at === -1 ? term : v.slice(at + 2).trim();
      if (!pattern || !use) throw new Error(`banned line "${v}" is not "<regex> => <word>"`);
      try {
        new RegExp(pattern, "i");
      } catch (err) {
        throw new Error(`banned pattern "${pattern}" is not a valid regex: ${err.message}`, {
          cause: err,
        });
      }
      return { banned: pattern, use };
    });
  return { term, order: orderOf(fields), meaning: body, banned };
}

/** @returns {{ title: string, order: number, column: string, intro: string }} */
export function parseSection(text) {
  const { fields, body } = splitFile(text);
  const heading = body.match(/^# (.+)(?:\n|$)/);
  if (!heading) throw new Error('needs a "# <section title>" line after the frontmatter');
  return {
    title: heading[1].trim(),
    order: orderOf(fields),
    column: one(fields, "column") ?? "Term",
    intro: body.slice(heading[0].length).trim(),
  };
}

const byOrder = (key) => (a, b) => a.order - b.order || a[key].localeCompare(b[key]);

/**
 * Reads the whole glossary folder. Errors name the file; a malformed file is left out.
 * @returns {{ intro: string, sections: object[], errors: string[] }}
 */
export function loadGlossary(dir) {
  const errors = [];
  const read = (path, parse) => {
    try {
      return parse(readFileSync(join(dir, path), "utf8"));
    } catch (err) {
      errors.push(`${path}: ${err.message}`);
      return null;
    }
  };
  let topText = null;
  try {
    topText = readFileSync(join(dir, "README.md"), "utf8");
  } catch {
    errors.push("README.md: missing (the page's title and intro)");
  }
  const top = topText === null ? null : read("README.md", splitFile);
  const sections = [];
  const seen = new Map();
  const folders = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const name of folders.map((e) => e.name).sort()) {
    const section = read(join(name, "README.md"), parseSection);
    if (!section) continue;
    const terms = [];
    for (const file of readdirSync(join(dir, name)).sort()) {
      if (!file.endsWith(".md") || file === "README.md") continue;
      const path = join(name, file);
      const term = read(path, parseTerm);
      if (!term) continue;
      if (seen.has(term.term))
        errors.push(`${path} and ${seen.get(term.term)} both name "${term.term}"`);
      seen.set(term.term, path);
      terms.push({ ...term, file: path });
    }
    sections.push({ ...section, dir: name, terms: terms.sort(byOrder("term")) });
  }
  return { intro: top?.body ?? "", sections: sections.sort(byOrder("title")), errors };
}

// Backslashes first, so an escaped pipe in the source can't end a cell.
const cell = (s) =>
  s
    .replace(/\s*\n\s*/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|");

/** The glossary as one markdown page. */
export function renderGlossary({ intro, sections }) {
  const parts = [intro];
  for (const s of sections) {
    parts.push(`## ${s.title}`);
    if (s.intro) parts.push(s.intro);
    if (s.terms.length > 0) {
      const rows = s.terms.map((t) => `| **${cell(t.term)}** | ${cell(t.meaning)} |`);
      parts.push([`| ${s.column} | Meaning |`, "| --- | --- |", ...rows].join("\n"));
    }
  }
  return parts.filter(Boolean).join("\n\n");
}

/**
 * Every term's banned synonyms, for ESLint `glossary/terms` (`strictPreset({ glossary: { terms } })`).
 * Throws on any malformed file, so lint fails until the glossary is fixed.
 */
export function glossaryBans(repoDir = ".") {
  const { sections, errors } = loadGlossary(findGlossaryDir(repoDir));
  if (errors.length > 0) throw new Error(`glossary: ${errors.join("; ")}`);
  return sections.flatMap((s) => s.terms.flatMap((t) => t.banned));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const glossary = loadGlossary(process.argv[2] ?? findGlossaryDir("."));
  if (glossary.errors.length > 0) {
    process.stderr.write(`glossary: ${glossary.errors.join("\nglossary: ")}\n`);
    process.exit(1);
  }
  process.stdout.write(`${renderGlossary(glossary)}\n`);
}
