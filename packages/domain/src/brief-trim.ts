import {
  BRIEF_SECTIONS,
  type BriefSectionTitle,
  type PendingSectionChange,
  type SectionId,
} from "@andy/contracts";
import { BRIEF_PATH, countWords } from "./brief";

/**
 * Which page sections the brief draws on and how their text is cut to the brief template's word
 * caps (AI-744). Pure, so the page can say what will be trimmed before the docs PR is sent.
 */

/** The brief section each page section feeds. */
export const BRIEF_SOURCES: Readonly<Partial<Record<SectionId, BriefSectionTitle>>> = {
  "product.overview": "Idea",
  "product.users": "Users and business",
  "product.goals": "Goals and non-goals",
  "architecture.constraints": "Architectural expectations",
  "product.questions": "Open questions",
};

/** Whether a change to this section changes the brief. */
export const feedsBrief = (id: SectionId): boolean => id in BRIEF_SOURCES;

export type Feeder = Pick<PendingSectionChange, "sectionId" | "path" | "markdown">;

const HEADING_LINE = /^#{1,6}\s+/;
const FENCE_LINE = /^\s*(```|~~~)/;

interface Fitted {
  body: string;
  trimmed: boolean;
}

/**
 * A section's text as a brief body: headings lose their `#` and code fences go, so the text can't
 * add a brief section; then cut at the word cap, on a word boundary.
 */
function fit(markdown: string, maxWords: number): Fitted {
  const lines = markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !FENCE_LINE.test(l))
    .map((l) => l.replace(HEADING_LINE, ""));
  const out: string[] = [];
  let words = 0;
  for (const line of lines) {
    const n = countWords(line);
    if (words + n <= maxWords) {
      out.push(line);
      words += n;
      continue;
    }
    const room = maxWords - words;
    if (room > 0) out.push(line.split(/\s+/).filter(Boolean).slice(0, room).join(" "));
    return { body: out.join("\n").trim(), trimmed: true };
  }
  return { body: out.join("\n").trim(), trimmed: false };
}

const capOf = (title: BriefSectionTitle): number =>
  BRIEF_SECTIONS.find((s) => s.title === title)?.maxWords ?? 0;

/** The pending changes that feed the brief, each with its brief section and fitted body. */
export function fitted(changes: readonly Feeder[]) {
  const out: { title: BriefSectionTitle; fit: Fitted }[] = [];
  for (const c of changes) {
    const title = BRIEF_SOURCES[c.sectionId];
    // A section mapped into the brief file is the brief's own text: nothing to build from it.
    if (title && c.path.split("#")[0] !== BRIEF_PATH) {
      out.push({ title, fit: fit(c.markdown, capOf(title)) });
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
