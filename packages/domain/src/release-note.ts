/**
 * The release-note block every PR description carries (AI-159, ADR-0121): three labelled lines,
 * parsed here and nowhere else. The PR check (`scripts/release-note-check.mjs`) imports this file
 * directly with Node's type stripping, so it must stay free of runtime imports.
 *
 *   What changed: <one plain sentence, at most 25 words: what Andy can now do or see>
 *   How it works: <at most 45 words: the mechanism>
 *   Needs you: <optional, at most 25 words: a step only Andy can take>
 *
 * A field's text runs from its label to the next blank line, label, other field line (such as
 * `Catch-up:`) or heading. The two required lines carry no code identifiers (plain-writing rule).
 * Labels may be
 * bold (`**What changed:**`) or list items. HTML comments and lines inside code fences are
 * skipped, so the template's hints and examples in a description never count. PR text is untrusted: this only extracts and measures it.
 */

/** Word caps per field. */
export const RELEASE_NOTE_CAPS = { whatChanged: 25, howItWorks: 45, needsYou: 25 } as const;

/** A stored field never exceeds this many characters, whatever its word count (ADR-0028). */
export const RELEASE_NOTE_MAX_CHARS = 400;

export interface ReleaseNoteFields {
  whatChanged: string;
  howItWorks: string;
  needsYou: string | null;
}

export interface ReleaseNoteParse {
  /** The fields, when both required ones are present (even if over a cap); else null. */
  note: ReleaseNoteFields | null;
  /** One plain sentence per problem; empty when the block is valid. */
  problems: string[];
}

type Field = keyof ReleaseNoteFields;

const LABELS: Record<Field, string> = {
  whatChanged: "What changed",
  howItWorks: "How it works",
  needsYou: "Needs you",
};

const FIELD_BY_LABEL: Record<string, Field> = {
  "what changed": "whatChanged",
  "how it works": "howItWorks",
  "needs you": "needsYou",
};

/** Field lines that follow the block in a description and are never note text (AI-1006). */
const OTHER_FIELDS = ["catch-up", "managed projects"];

/** True for a line that starts another field, like `Catch-up: none` or `- **Catch-up:** none`. */
function isOtherFieldLine(line: string): boolean {
  let s = line.trimStart();
  if ((s.startsWith("- ") || s.startsWith("* ")) && !s.startsWith("**")) s = s.slice(2).trimStart();
  s = dropBold(s).trimStart().toLowerCase();
  const name = OTHER_FIELDS.find((n) => s.startsWith(n));
  return (
    name !== undefined && dropBold(s.slice(name.length).trimStart()).trimStart().startsWith(":")
  );
}

/**
 * A stored "How it works" without a `Catch-up:` tail that older parsers took in (AI-1006). Text
 * is already one line, so the tail runs to the end.
 */
export function withoutOtherFields(text: string): string {
  const lower = text.toLowerCase();
  let cut = text.length;
  for (const name of OTHER_FIELDS) {
    let i = lower.indexOf(`${name}:`);
    while (i >= 0 && i > 0 && !/\s/.test(text.charAt(i - 1))) i = lower.indexOf(`${name}:`, i + 1);
    if (i >= 0 && i < cut) cut = i;
  }
  return text.slice(0, cut).trimEnd();
}

/** Brand words and style names that look like identifiers but are plain English (lowercase). */
const PLAIN_WORDS = new Set([
  "ios",
  "ipados",
  "macos",
  "watchos",
  "tvos",
  "iphone",
  "ipad",
  "imac",
  "icloud",
  "ebay",
  "camelcase",
  "snake_case",
]);

/** Code identifiers in text: camelCase and snake_case words, each once. */
export function codeIdentifiers(text: string): string[] {
  const found = text.match(/\b[a-z][a-z0-9]*(?:[A-Z][A-Za-z0-9]*|(?:_[a-z0-9]+)+)\b/g) ?? [];
  return [...new Set(found)].filter((w) => !PLAIN_WORDS.has(w.toLowerCase()));
}

const dropBold = (s: string) => (s.startsWith("**") || s.startsWith("__") ? s.slice(2) : s);

/**
 * `What changed:`, `**What changed:**`, `- **What changed**:` … at the start of a line, read
 * step by step (no backtracking regex on PR text). Returns the field and the text after it.
 */
export function labelOf(line: string): [Field, string] | null {
  let s = line.trimStart();
  if ((s.startsWith("- ") || s.startsWith("* ")) && !s.startsWith("**")) s = s.slice(2).trimStart();
  s = dropBold(s).trimStart();
  const lower = s.slice(0, 12).toLowerCase();
  const name = Object.keys(FIELD_BY_LABEL).find((n) => lower.startsWith(n));
  if (!name) return null;
  let rest = dropBold(s.slice(name.length).trimStart()).trimStart();
  if (!rest.startsWith(":")) return null;
  rest = dropBold(rest.slice(1).trimStart()).trimStart();
  return [FIELD_BY_LABEL[name]!, rest];
}

export const releaseNoteWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

const clean = (text: string) => text.replace(/\s+/g, " ").trim();

/**
 * Drops HTML comments in one linear pass (no regex: no backtracking on many `<!--`). An unclosed
 * comment runs to the end, as in HTML, so no `<!--` survives.
 */
export function stripComments(text: string): string {
  let out = "";
  let i = 0;
  for (;;) {
    const start = text.indexOf("<!--", i);
    if (start < 0) return out + text.slice(i);
    out += text.slice(i, start);
    const end = text.indexOf("-->", start + 4);
    if (end < 0) return out;
    i = end + 3;
  }
}

/** Finds each field's first occurrence outside code fences. */
function extract(body: string): Partial<Record<Field, string>> {
  const found: Partial<Record<Field, string>> = {};
  let current: Field | null = null;
  let parts: string[] = [];
  let fenced = false;
  const close = () => {
    if (current && found[current] === undefined) found[current] = clean(parts.join(" "));
    current = null;
    parts = [];
  };
  // Comments are the PR template's hints, never note text.
  for (const line of stripComments(body).split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      close();
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const label = labelOf(line);
    if (label) {
      close();
      [current, parts] = [label[0], [label[1]]];
      continue;
    }
    if (!current) continue;
    if (line.trim() === "" || isOtherFieldLine(line) || /^\s*(#|<!--)/.test(line)) close();
    else parts.push(line);
  }
  close();
  return found;
}

/** Parses and checks the block: missing required fields, empty fields and word caps. */
export function parseReleaseNote(body: string | null | undefined): ReleaseNoteParse {
  const found = extract(body ?? "");
  const problems: string[] = [];
  for (const field of ["whatChanged", "howItWorks"] as const) {
    if (!found[field]) problems.push(`"${LABELS[field]}:" is missing or empty.`);
  }
  for (const field of Object.keys(RELEASE_NOTE_CAPS) as Field[]) {
    const text = found[field];
    if (!text) continue;
    const words = releaseNoteWords(text);
    const cap = RELEASE_NOTE_CAPS[field];
    if (words > cap) {
      problems.push(
        `"${LABELS[field]}:" is ${words} words; the cap is ${cap} (${words - cap} over).`,
      );
    }
  }
  for (const field of ["whatChanged", "howItWorks"] as const) {
    for (const word of codeIdentifiers(found[field] ?? "")) {
      problems.push(
        `"${LABELS[field]}:" has the code name "${word}"; say what it does in plain words.`,
      );
    }
  }
  if (found.needsYou === "") problems.push(`"${LABELS.needsYou}:" is empty: remove it or fill it.`);
  const note =
    found.whatChanged && found.howItWorks
      ? {
          whatChanged: found.whatChanged.slice(0, RELEASE_NOTE_MAX_CHARS),
          howItWorks: found.howItWorks.slice(0, RELEASE_NOTE_MAX_CHARS),
          needsYou: found.needsYou ? found.needsYou.slice(0, RELEASE_NOTE_MAX_CHARS) : null,
        }
      : null;
  return { note, problems };
}

/**
 * The first sentence of a description's first prose paragraph, for notes written before the
 * block existed (the backfill). Skips headings, links-only lines, comments, lists' markers and
 * code; cuts to the field's word cap with "…". Empty when there is no prose.
 */
export function firstSentence(
  body: string | null | undefined,
  maxWords: number = RELEASE_NOTE_CAPS.whatChanged,
) {
  let fenced = false;
  for (const raw of (body ?? "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    const line = raw.replace(/^\s*(?:[-*]|\d+\.)\s+/, "").trim();
    if (fenced || !line || /^(#|<!--|>|\|)/.test(line)) continue;
    if (/^(ticket:\s*)?<?https?:\/\/\S+>?$/i.test(line)) continue;
    const text = clean(line.replace(/\*\*|__|`/g, ""));
    const sentence = /^(.+?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
    const words = sentence.split(" ");
    const capped = words.length > maxWords ? `${words.slice(0, maxWords).join(" ")}…` : sentence;
    return capped.slice(0, RELEASE_NOTE_MAX_CHARS);
  }
  return "";
}

/**
 * The sections every PR description carries after the release-note block (AI-666): build, App
 * and session PRs, here and in managed repos, from this one list. The `release-note` check fails
 * a description missing one or leaving it empty; an alias is an older heading that still counts.
 */
export const PR_SECTIONS = [
  { heading: "Summary", aliases: ["What"], hint: "what the PR changes, in plain words" },
  { heading: "Risks", aliases: [], hint: 'what could break and how badly, or "None"' },
  {
    heading: "How verified",
    aliases: ["Verification"],
    hint: "the tests, checks or steps that show it works",
  },
] as const;

export type PrSectionHeading = (typeof PR_SECTIONS)[number]["heading"];

/** `## Risks`, `### **Risks:**` → level and lower-case name; null for a non-heading line. */
function headingOf(line: string): { level: number; name: string } | null {
  const s = line.trimStart();
  let level = 0;
  while (level < s.length && s[level] === "#") level++;
  if (level === 0 || level > 6 || (s[level] !== " " && s[level] !== "\t")) return null;
  let name = s.slice(level).trim();
  while (name.endsWith("#")) name = name.slice(0, -1).trimEnd();
  name = name.replace(/\*\*|__/g, "").trim();
  if (name.endsWith(":")) name = name.slice(0, -1).trimEnd();
  return { level, name: name.toLowerCase() };
}

/**
 * One plain sentence per required section that is missing or empty (HTML comments and blank
 * lines don't count as text; lines in code fences do). Empty when the description has them all.
 */
export function prSectionProblems(body: string | null | undefined): string[] {
  const lines = stripComments(body ?? "").split(/\r?\n/);
  const found = new Map<string, boolean>();
  let open: { key: string; level: number } | null = null;
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? null : headingOf(line);
    if (heading) {
      // A required heading always starts its section (unless it already has text); any other
      // heading at the same or a higher level ends the open one.
      const section = PR_SECTIONS.find(
        (s) =>
          s.heading.toLowerCase() === heading.name ||
          s.aliases.some((a) => a.toLowerCase() === heading.name),
      );
      if (section && !found.get(section.heading)) {
        found.set(section.heading, false);
        open = { key: section.heading, level: heading.level };
        continue;
      }
      if (open && heading.level <= open.level) open = null;
    }
    if (open && line.trim() !== "") found.set(open.key, true);
  }
  return PR_SECTIONS.flatMap(({ heading, hint }) => {
    if (!found.has(heading)) return [`"## ${heading}" is missing: add it with ${hint}.`];
    if (!found.get(heading)) return [`"## ${heading}" is empty: write ${hint}.`];
    return [];
  });
}

/** The required sections as markdown, in order, each with its text (trimmed). */
export function renderPrSections(text: Record<PrSectionHeading, string>): string {
  return PR_SECTIONS.map(({ heading }) => `## ${heading}\n\n${text[heading].trim()}`).join("\n\n");
}
