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

export type Feeder = Pick<PendingSectionChange, "sectionId" | "path" | "markdown">;

const HEADING_LINE = /^#{1,6}\s+/;
const FENCE_LINE = /^\s*(```|~~~)/;

export interface Fitted {
  body: string;
  trimmed: boolean;
}

/**
 * A section's text as a brief body: headings lose their `#` and code fences go, so the text can't
 * add a brief section; then cut at the word cap, on a word boundary.
 */
function fit(markdown: string, maxWords: number): Fitted {
  const all = markdown
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !FENCE_LINE.test(l));
  // The section's own title line is not part of its answer.
  const first = all.findIndex((l) => l.trim() !== "");
  if (first >= 0 && HEADING_LINE.test(all[first] ?? "")) all.splice(first, 1);
  const lines = all.map((l) => l.replace(HEADING_LINE, ""));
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
  const out: { title: BriefSectionTitle; slot?: BriefSource["slot"]; fit: Fitted }[] = [];
  for (const c of changes) {
    const src = BRIEF_SOURCES[c.sectionId];
    // A section mapped into the brief file is the brief's own text: nothing to build from it.
    if (src && c.path.split("#")[0] !== BRIEF_PATH) {
      out.push({ title: src.title, slot: src.slot, fit: fit(c.markdown, capOf(src)) });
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
