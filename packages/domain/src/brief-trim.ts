import {
  BRIEF_SECTIONS,
  type BriefSectionTitle,
  type PendingSectionChange,
  type SectionId,
} from "@andy/contracts";
import { BRIEF_PATH, countWords, FUTURE_IDEAS_NOTE } from "./brief-render";

/**
 * Which page sections the brief draws on and how their text is cut to the brief template's word
 * caps (AI-744). Pure, so the page can say what will be trimmed before the docs PR is sent.
 */

/** The brief section each page section feeds. */
export interface BriefSource {
  title: BriefSectionTitle;
  /**
   * The template line the page section owns, when the brief section holds several answers: only
   * that line is rewritten, the others stay. Without it the page section owns the whole section.
   */
  slot?: "idea" | "users" | "constraints";
}

export const BRIEF_SOURCES: Readonly<Partial<Record<SectionId, BriefSource>>> = {
  "product.overview": { title: "Idea", slot: "idea" },
  "product.users": { title: "Users and business", slot: "users" },
  "product.goals": { title: "Goals and non-goals" },
  "architecture.constraints": { title: "Architectural expectations", slot: "constraints" },
  "product.questions": { title: "Open questions" },
  "product.future": { title: "Future ideas" },
};

/** Whether a change to this section changes the brief. */
export const feedsBrief = (id: SectionId): boolean => id in BRIEF_SOURCES;

export type Feeder = Pick<PendingSectionChange, "sectionId" | "path" | "markdown"> &
  Partial<Pick<PendingSectionChange, "source">>;

const HEADING_LINE = /^#{1,6}\s+/;
const FENCE_LINE = /^\s*(```|~~~)/;
/** A list item's mark: `-`, `*`, `+` or `1.` / `1)`, then a space. */
export const LIST_MARK = /^\s*(?:[-*+]|\d+[.)])\s+/;
/** A sentence end: `.`, `!` or `?`, any closing quote, bracket or emphasis, then a space or the end. */
const SENTENCE_END = /[.!?]["'\u2019\u201d)\]*_]*(?=\s|$)/g;
/** A word whose `.` is an abbreviation's, not a sentence end: e.g., i.e., etc., vs., cf., titles, capital initials. */
const ABBREVIATION = /(?:^|[\s("'\u201c])(?:[Ee]\.g|[Ii]\.e|[Ee]tc|[Vv]s|[Cc]f|Mrs?|Ms|Dr|[A-Z])$/;
/** `etc.` before a capitalised word ends its sentence ("..., etc. Keep the repo public."). */
const ETC = /(?:^|[\s("'\u201c])[Ee]tc$/;
/** A capital letter's `.` may be an initial ("J. Smith") or a sentence end ("Plan B. Then"). */
const INITIAL = /(?:^|[\s("'\u201c])[A-Z]$/;
const NEXT_CAPITAL = /^\s+["'\u201c(]*[A-Z]/;

export interface Fitted {
  body: string;
  trimmed: boolean;
}

/**
 * The longest start of `text` that ends a sentence and has at most `maxWords` words; "" when not
 * even the first sentence fits (AI-1304: a cut never stops mid-sentence). A capital initial before
 * a capitalised word ("Plan B. Then") is a cut point only when no clearer sentence end fits.
 */
export function cutAtSentence(text: string, maxWords: number): string {
  let best = "";
  let fallback = "";
  for (const m of text.matchAll(SENTENCE_END)) {
    const end = m.index + m[0].length;
    const head = text.slice(0, end).trim();
    if (countWords(head) > maxWords) break;
    const before = text.slice(0, m.index);
    if (m[0].startsWith(".") && ABBREVIATION.test(before)) {
      const capitalNext = end === text.length || NEXT_CAPITAL.test(text.slice(end));
      if (capitalNext && ETC.test(before)) best = head;
      else if (capitalNext && INITIAL.test(before)) fallback = head;
      continue;
    }
    best = head;
  }
  return best || fallback;
}

/** A block the cut keeps whole or not at all: a paragraph, a list item or a heading line. */
interface Unit {
  lines: string[];
  /** A blank line came before it. */
  gap: boolean;
}

function unitsOf(lines: readonly string[], headings: ReadonlySet<number>): Unit[] {
  const out: Unit[] = [];
  let cur: Unit | null = null;
  let gap = false;
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") {
      cur = null;
      gap = true;
      continue;
    }
    if (cur && !headings.has(i) && !headings.has(i - 1) && !LIST_MARK.test(line)) {
      cur.lines.push(line);
    } else {
      cur = { lines: [line], gap: gap && out.length > 0 };
      out.push(cur);
    }
    gap = false;
  }
  return out;
}

const joinUnits = (units: readonly Unit[]) =>
  units.map((u, i) => (i === 0 ? "" : u.gap ? "\n\n" : "\n") + u.lines.join("\n")).join("");

/**
 * A section's text as a brief body: headings lose their `#` and code fences go, so the text can't
 * add a brief section; then cut at the word cap at the end of a paragraph, list item or sentence,
 * never mid-sentence (AI-1304).
 */
function fit(markdown: string, maxWords: number): Fitted {
  const all = markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !FENCE_LINE.test(l));
  // The section's own title line is not part of its answer.
  const first = all.findIndex((l) => l.trim() !== "");
  if (first >= 0 && HEADING_LINE.test(all[first] ?? "")) all.splice(first, 1);
  const headings = new Set(all.flatMap((l, i) => (HEADING_LINE.test(l) ? [i] : [])));
  const lines = all.map((l) => l.replace(HEADING_LINE, ""));
  const out: Unit[] = [];
  let words = 0;
  for (const unit of unitsOf(lines, headings)) {
    const n = countWords(unit.lines.join(" "));
    if (words + n <= maxWords) {
      out.push(unit);
      words += n;
      continue;
    }
    // The unit's whole sentences that fit, on one line, its list mark kept.
    const text = unit.lines.join(" ").replace(/\s+/g, " ").trim();
    const mark = LIST_MARK.exec(text)?.[0] ?? "";
    const head = cutAtSentence(text.slice(mark.length), maxWords - words - countWords(mark));
    if (head !== "") out.push({ lines: [`${mark}${head}`], gap: unit.gap });
    return { body: joinUnits(out).trim(), trimmed: true };
  }
  return { body: joinUnits(out).trim(), trimmed: false };
}

/** A whole section's cap, or an equal share of it for one answer line of several. */
function capOf({ title, slot }: BriefSource): number {
  const sec = BRIEF_SECTIONS.find((s) => s.title === title);
  if (!sec) return 0;
  // The brief writes its fixed note above the ideas (AI-937): the note shares the cap.
  if (title === "Future ideas") return sec.maxWords - countWords(FUTURE_IDEAS_NOTE);
  return slot ? Math.floor(sec.maxWords / sec.fields.length) : sec.maxWords;
}

/** The pending changes that feed the brief, each with its brief section and fitted body. */
export function fitted(changes: readonly Feeder[]) {
  const out: {
    title: BriefSectionTitle;
    slot?: BriefSource["slot"];
    fit: Fitted;
    source?: Feeder["source"];
  }[] = [];
  for (const c of changes) {
    const src = BRIEF_SOURCES[c.sectionId];
    // A section mapped into the brief file is the brief's own text: nothing to build from it.
    if (src && c.path.split("#")[0] !== BRIEF_PATH) {
      out.push({
        title: src.title,
        slot: src.slot,
        fit: fit(c.markdown, capOf(src)),
        source: c.source,
      });
    }
  }
  return out;
}

/** Brief sections whose source text is over the template's cap: what the page says was trimmed. */
export function briefTrimmed(changes: readonly Feeder[]): BriefSectionTitle[] {
  return fitted(changes)
    .filter((f) => f.fit.trimmed)
    .map((f) => f.title);
}
