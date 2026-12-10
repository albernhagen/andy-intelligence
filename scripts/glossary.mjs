#!/usr/bin/env node
// Glossary, one file per term (AI-728). The page was one 109-line file that 12 of 81 PRs changed,
// so it conflicted often. Now each term is its own file and the page is generated from them
// (as AI-608 did for the shared doc lists). Adding or renaming a term edits one small file.
//
// Layout, under `docs/glossary/`:
//   _head.md            frontmatter `page:` (the generated page's path); body = the page's title and intro
//   _sections/<NN>-<id>.md   one per section; frontmatter `title:`; body = the section's intro prose.
//                       The number sorts the sections.
//   <slug>.md           one per term; frontmatter `term:`, `section:` (a section id), optional
//                       `banned:` (a list of "regex => what to say instead" for the glossary/terms
//                       lint); body = the term's meaning, one paragraph.
//
// Usage: node scripts/glossary.mjs [repo-dir]            writes the page
//        node scripts/glossary.mjs --check [repo-dir]    exits 1 when the page is out of date
// Runs first in the root `lint`. Managed projects get this file and the same layout (AI-728).
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const GLOSSARY_DIR = "docs/glossary";
const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");

/** @returns {{ meta: Record<string, string | string[]>, body: string }} */
export function parseDoc(text, name = "file") {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") throw new Error(`${name}: must start with a --- frontmatter block`);
  const end = lines.indexOf("---", 1);
  if (end === -1) throw new Error(`${name}: frontmatter is not closed with ---`);
  const meta = {};
  let list = null;
  for (const line of lines.slice(1, end)) {
    const item = /^\s+-\s+(.*)$/.exec(line);
    if (item && list) {
      list.push(item[1].trim().replace(/^"(.*)"$/, "$1"));
      continue;
    }
    const pair = /^([a-z]+):\s*(.*)$/.exec(line);
    if (!pair) throw new Error(`${name}: cannot read frontmatter line "${line}"`);
    if (pair[2] === "") {
      list = [];
      meta[pair[1]] = list;
    } else {
      list = null;
      meta[pair[1]] = pair[2].trim().replace(/^"(.*)"$/, "$1");
    }
  }
  return {
    meta,
    body: lines
      .slice(end + 1)
      .join("\n")
      .trim(),
  };
}

/** Reads the glossary folder: { page, head, sections, terms }. Throws a message naming the bad file. */
export function loadGlossary(root = REPO) {
  const dir = join(root, GLOSSARY_DIR);
  const headDoc = parseDoc(readFileSync(join(dir, "_head.md"), "utf8"), "_head.md");
  const page = headDoc.meta.page;
  if (typeof page !== "string" || !page) throw new Error("_head.md: needs a `page:` path");
  const sections = readdirSync(join(dir, "_sections"))
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => {
      const { meta, body } = parseDoc(readFileSync(join(dir, "_sections", f), "utf8"), f);
      if (typeof meta.title !== "string") throw new Error(`_sections/${f}: needs a title`);
      return { id: f.replace(/^\d+-/, "").replace(/\.md$/, ""), title: meta.title, intro: body };
    });
  const terms = readdirSync(dir)
    .filter((f) => f.endsWith(".md") && !f.startsWith("_"))
    .sort()
    .map((f) => {
      const { meta, body } = parseDoc(readFileSync(join(dir, f), "utf8"), f);
      if (typeof meta.term !== "string" || !meta.term) throw new Error(`${f}: needs a term`);
      if (!sections.some((s) => s.id === meta.section)) {
        throw new Error(`${f}: section "${meta.section}" is not a file in _sections/`);
      }
      if (!body) throw new Error(`${f}: needs a meaning after the frontmatter`);
      const banned = [].concat(meta.banned ?? []).map((entry) => {
        const [regex, use] = entry.split(" => ");
        if (!regex || !use) throw new Error(`${f}: banned entry "${entry}" is not "regex => use"`);
        return { banned: regex, use };
      });
      return {
        term: meta.term,
        section: meta.section,
        meaning: body.replace(/\s*\n\s*/g, " "),
        banned,
      };
    });
  const names = new Set();
  for (const t of terms) {
    const key = t.term.toLowerCase();
    if (names.has(key)) throw new Error(`two files define the term "${t.term}"`);
    names.add(key);
  }
  return { page, head: headDoc.body, sections, terms };
}

/** The banned synonyms from every term file, in the shape the `glossary/terms` lint takes. */
export function bannedTerms(root = REPO) {
  return loadGlossary(root).terms.flatMap((t) => t.banned);
}

/** A markdown table padded the way Prettier pads it, so `prettier --check` accepts the page. */
function table(rows) {
  const cells = [
    ["Term", "Meaning"],
    ...rows.map((r) => [`**${r.term}**`, r.meaning.replace(/\|/g, "\\|")]),
  ];
  const widths = [0, 1].map((i) => Math.max(3, ...cells.map((r) => r[i].length)));
  const line = (r) => `| ${r.map((c, i) => c.padEnd(widths[i])).join(" | ")} |`;
  return [
    line(cells[0]),
    `| ${widths.map((w) => "-".repeat(w)).join(" | ")} |`,
    ...cells.slice(1).map(line),
  ].join("\n");
}

export function renderGlossary({ head, sections, terms }) {
  const out = [head, ""];
  for (const s of sections) {
    out.push(`## ${s.title}`, "");
    if (s.intro) out.push(s.intro, "");
    const mine = terms
      .filter((t) => t.section === s.id)
      .sort((a, b) => a.term.localeCompare(b.term, "en", { sensitivity: "base" }));
    if (mine.length) out.push(table(mine), "");
  }
  return out.join("\n").replace(/\n+$/, "\n");
}

/** Writes the page when it changed (through a rename); returns whether it did. */
export function generate(root = REPO) {
  const glossary = loadGlossary(root);
  const path = join(root, glossary.page);
  const next = renderGlossary(glossary);
  if (existsSync(path) && readFileSync(path, "utf8") === next) return false;
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, next);
  renameSync(tmp, path);
  return true;
}

/** Null when the page is current, else the problem with the fix. */
export function check(root = REPO) {
  const glossary = loadGlossary(root);
  const path = join(root, glossary.page);
  const current = existsSync(path) ? readFileSync(path, "utf8") : null;
  return current === renderGlossary(glossary)
    ? null
    : `${glossary.page} is out of date: run \`node scripts/glossary.mjs\` and commit it (edit the terms in ${GLOSSARY_DIR}/, not the page).`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const checkOnly = args.includes("--check");
  const root = args.find((a) => !a.startsWith("--")) ?? REPO;
  try {
    if (checkOnly) {
      const problem = check(root);
      if (problem) {
        process.stderr.write(`glossary: ${problem}\n`);
        process.exit(1);
      }
    } else if (generate(root)) {
      process.stdout.write("glossary: page written\n");
    }
  } catch (err) {
    process.stderr.write(`glossary: ${err.message}\n`);
    process.exit(1);
  }
}
