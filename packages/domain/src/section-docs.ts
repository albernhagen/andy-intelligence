import type { FeatureDoc, GlossaryGroup, GlossaryTerm } from "@andy/contracts";

/**
 * AI-1010: the Product page's Features and Glossary sections when each is backed by a folder.
 * Features: one row per feature doc (`scripts/features.mjs` format: `# title`, a what-it-does
 * paragraph, `**How it works:**`, `**How to use:**`). Glossary: one group per subfolder and one
 * term per file (`scripts/glossary.mjs` format); the glossary's own README (maintainer notes on
 * the lint rule and layout) is never read. The files are untrusted repo text: parsed leniently,
 * shown, never obeyed. A file that can't be read, or a glossary file that fails to parse, is
 * named in `skipped`; the rest still show.
 */

/** Files one folder section reads at most per read (ADR-0191: a cap before the fan-out). */
export const SECTION_MAX_DOC_READS = 200;
/** Reads in flight at once, so a big folder doesn't burst the code host. */
const READ_BATCH = 10;
/** Characters kept of one feature text or glossary meaning. */
export const DOC_TEXT_MAX = 1500;

const WORKS = "**How it works:**";
const HOW = "**How to use:**";

const cap = (s: string) => (s.length > DOC_TEXT_MAX ? `${s.slice(0, DOC_TEXT_MAX)}…` : s);
const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/**
 * One feature doc: its title (first line `# …`), its what-it-does paragraph (the text between the
 * title and the first How line; the How it works line when that is empty) and its How to use line.
 * Never throws: a doc without a title or a How to use line comes back with `wellFormed` false.
 */
export function parseFeatureDoc(path: string, text: string): FeatureDoc {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const heading = /^# (.+)$/.exec(lines[0] ?? "")?.[1]?.trim() ?? "";
  const title = heading === "" ? null : heading;
  const howAt = lines.findIndex((l) => l.startsWith(HOW));
  const worksAt = lines.findIndex((l) => l.startsWith(WORKS));
  const stops = [howAt, worksAt].filter((i) => i >= 0);
  const end = stops.length > 0 ? Math.min(...stops) : lines.length;
  const what = lines
    .slice(title ? 1 : 0, end)
    .join("\n")
    .trim();
  const works = worksAt >= 0 ? (lines[worksAt] ?? "").slice(WORKS.length).trim() : "";
  const howToUse = howAt >= 0 ? howToUseOf(lines, howAt) : "";
  return {
    path,
    name: fileName(path),
    title,
    howItWorks: cap(what || works),
    howToUse: cap(howToUse),
    wellFormed: title !== null && howToUse !== "",
  };
}

/**
 * The How to use line's text; when the label stands alone (`**How to use:**` then a list), the
 * block under it, up to the next blank line.
 */
function howToUseOf(lines: readonly string[], at: number): string {
  const inline = (lines[at] ?? "").slice(HOW.length).trim();
  if (inline) return inline;
  let i = at + 1;
  while (i < lines.length && !lines[i]?.trim()) i++;
  const block: string[] = [];
  for (; i < lines.length && lines[i]?.trim(); i++) block.push(lines[i] ?? "");
  return block.join("\n").trim();
}

/** A file's frontmatter (`key: value` lines between `---`) and its body, as `glossary.mjs` reads it. */
function splitFrontmatter(text: string): { fields: Map<string, string>; body: string } {
  const src = text.replace(/\r\n/g, "\n");
  const block = /^---\n([\s\S]*?)\n?---\n?/.exec(src);
  const fields = new Map<string, string>();
  for (const line of block?.[1]?.split("\n") ?? []) {
    if (!line.trim()) continue;
    const at = line.indexOf(":");
    if (at <= 0) throw new Error(`frontmatter line "${line}" is not "key: value"`);
    const key = line.slice(0, at).trim();
    // `banned:` repeats; only the first of a key is kept, and only `term` and `order` are used.
    if (!fields.has(key)) fields.set(key, line.slice(at + 1).trim());
  }
  return { fields, body: (block ? src.slice(block[0].length) : src).trim() };
}

function orderOf(fields: Map<string, string>): number {
  const raw = fields.get("order");
  if (raw === undefined) return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`order "${raw}" is not a number`);
  return n;
}

/** A glossary term file: `term` (required) and `order` frontmatter, the meaning as its body. */
export function parseGlossaryTerm(path: string, text: string): GlossaryTerm & { order: number } {
  const { fields, body } = splitFrontmatter(text);
  const term = fields.get("term");
  if (!term) throw new Error("needs a `term:` frontmatter line");
  if (!body) throw new Error("needs a meaning");
  return { term, meaning: cap(body), path, order: orderOf(fields) };
}

/** A glossary group's README: `order` frontmatter, then `# <title>` and any intro text. */
export function parseGlossaryGroup(text: string): { title: string; intro: string; order: number } {
  const { fields, body } = splitFrontmatter(text);
  const heading = /^# (.+)(?:\n|$)/.exec(body);
  if (!heading?.[1]) throw new Error('needs a "# <section title>" line');
  const intro = cap(body.slice(heading[0].length).trim());
  return { title: heading[1].trim(), intro, order: orderOf(fields) };
}

type Read = (path: string) => Promise<string | null>;

/** Reads each path, `READ_BATCH` at a time; a failed or missing read is null. */
async function readEach(paths: readonly string[], read: Read): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  for (let i = 0; i < paths.length; i += READ_BATCH) {
    const batch = paths.slice(i, i + READ_BATCH);
    const texts = await Promise.all(batch.map((p) => read(p).catch(() => null)));
    batch.forEach((p, j) => out.set(p, texts[j] ?? null));
  }
  return out;
}

export interface FeatureDocsRead {
  features: FeatureDoc[];
  skipped: string[];
  /** Reads that threw or came back empty: may pass next time, unlike a file that won't parse. */
  failed: string[];
  /** More docs than `SECTION_MAX_DOC_READS`: the first ones by file name were read. */
  truncated: boolean;
}

/**
 * The feature docs of `folder` (no trailing slash) from its file names: every `.md` but the
 * folder's README, by file name, at most `SECTION_MAX_DOC_READS`.
 */
export async function readFeatureDocs(
  folder: string,
  names: readonly string[],
  read: Read,
): Promise<FeatureDocsRead> {
  const all = names.filter((n) => n.endsWith(".md") && n !== "README.md").sort();
  const paths = all.slice(0, SECTION_MAX_DOC_READS).map((n) => `${folder}/${n}`);
  const texts = await readEach(paths, read);
  const features: FeatureDoc[] = [];
  const skipped: string[] = [];
  for (const path of paths) {
    const text = texts.get(path) ?? null;
    if (text === null) skipped.push(path);
    else features.push(parseFeatureDoc(path, text));
  }
  return { features, skipped, failed: [...skipped], truncated: all.length > paths.length };
}

export interface GlossaryRead {
  glossary: GlossaryGroup[];
  skipped: string[];
  /** Reads that threw or came back empty: may pass next time, unlike a file that won't parse. */
  failed: string[];
  truncated: boolean;
}

const byOrder =
  <K extends string>(key: K) =>
  (a: { order: number } & Record<K, string>, b: { order: number } & Record<K, string>) =>
    a.order - b.order || a[key].localeCompare(b[key]);

/**
 * The glossary of `folder` (no trailing slash) from every repo path: each subfolder with a
 * `README.md` is a group, each other `.md` in it a term; groups and terms sort by `order`, then
 * name. The folder's own README and deeper files are not read. At most `SECTION_MAX_DOC_READS`
 * files, by path.
 */
export async function readGlossary(
  folder: string,
  repoPaths: readonly string[],
  read: Read,
): Promise<GlossaryRead> {
  const prefix = `${folder}/`;
  const all = repoPaths
    .filter((p) => p.startsWith(prefix) && /^[^/]+\/[^/]+\.md$/.test(p.slice(prefix.length)))
    .sort();
  const paths = all.slice(0, SECTION_MAX_DOC_READS);
  const texts = await readEach(paths, read);
  const skipped: string[] = [];
  const failed: string[] = [];
  const parse = <T>(path: string, fn: (text: string) => T): T | null => {
    const text = texts.get(path) ?? null;
    if (text === null) {
      skipped.push(path);
      failed.push(path);
      return null;
    }
    try {
      return fn(text);
    } catch {
      skipped.push(path);
      return null;
    }
  };
  const dirs = [...new Set(paths.map((p) => p.slice(0, p.lastIndexOf("/"))))];
  const groups: (GlossaryGroup & { order: number })[] = [];
  for (const dir of dirs) {
    const readme = `${dir}/README.md`;
    const files = paths.filter((p) => p.startsWith(`${dir}/`) && p !== readme);
    const group = paths.includes(readme) ? parse(readme, parseGlossaryGroup) : null;
    if (!group) {
      // No group title: its terms have nowhere to go, so they are named as skipped too.
      if (!paths.includes(readme)) skipped.push(readme);
      skipped.push(...files);
      continue;
    }
    const terms = files
      .map((p) => parse(p, (text) => parseGlossaryTerm(p, text)))
      .filter((t) => t !== null)
      .sort(byOrder("term"))
      .map(({ term, meaning, path }) => ({ term, meaning, path }));
    groups.push({ ...group, path: `${dir}/`, terms });
  }
  const glossary = groups
    .sort(byOrder("title"))
    .map(({ title, intro, path, terms }) => ({ title, intro, path, terms }));
  return {
    glossary,
    skipped: [...new Set(skipped)].sort(),
    failed: [...new Set(failed)].sort(),
    truncated: all.length > paths.length,
  };
}
