import { BRIEF_LIST_ITEMS, FUTURE_IDEAS_MAX_WORDS } from "@andy/contracts";
import { countWords, FUTURE_IDEAS_NOTE, plainAnswer } from "./brief-render";
import { fitted, type Feeder } from "./brief-trim";
import { headingRange, headingSlug } from "./sections";

/**
 * The brief built from the Product page (AI-744): when a docs PR changes a section the brief
 * draws on, the same PR rewrites that part of `docs/product/brief.md`. A plain template, no model
 * call; each section's text is cut to the template's cap (`brief-trim.ts`). Vision and the brief's
 * heading stay as the brief has them.
 */

const SLOT_LINE: Record<"users" | "constraints", string> = {
  users: "- **Users:** ",
  constraints: "- **Constraints:** ",
};

/** Replaces one template line; false when the brief has no such line. */
function replaceLine(lines: string[], from: number, to: number, prefix: string, text: string) {
  const at = lines.findIndex((l, i) => i >= from && i < to && l.startsWith(prefix));
  if (at < 0) return false;
  lines[at] = `${prefix}${text}`;
  return true;
}

/** The Product page's future ideas as brief items: one per non-empty line, list marks dropped. */
function futureItems(body: string): string[] {
  return body
    .split("\n")
    .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim())
    .filter((l) => l !== "");
}

/**
 * The brief's Future ideas section as `renderBrief` writes it (AI-937): the note, then one bullet
 * per idea, so it reads back as answers; no ideas, no section.
 */
function withFutureIdeas(text: string, items: string[]): string {
  const range = headingRange(text, headingSlug("Future ideas"));
  const lines = text.split("\n");
  const kept = range ? [...lines.slice(0, range.heading), ...lines.slice(range.end)] : lines;
  const base = kept.join("\n").trimEnd();
  // Bullet marks count as words, as `renderBrief` counts them: cut to the section's cap.
  let room = FUTURE_IDEAS_MAX_WORDS - countWords(FUTURE_IDEAS_NOTE);
  const out: string[] = [];
  for (const item of items.slice(0, BRIEF_LIST_ITEMS)) {
    // A bullet needs its mark plus at least one word.
    if (room < 2) break;
    const words = plainAnswer(item)
      .split(" ")
      .slice(0, room - 1);
    out.push(`- ${words.join(" ")}`);
    room -= words.length + 1;
  }
  if (out.length === 0) return `${base}\n`;
  const bullets = out.join("\n");
  return `${base}\n\n## Future ideas\n\n${FUTURE_IDEAS_NOTE}\n\n${bullets}\n`;
}

/**
 * The brief with each fed section rewritten from the pending changes; others untouched. A page
 * section that owns one answer of a brief section rewrites only that answer's line, kept on one
 * line as the template writes it, so the brief still reads back as answers.
 */
export function buildBrief(base: string, changes: readonly Feeder[]): string {
  let text = base.replace(/\r\n/g, "\n");
  for (const { title, slot, fit: f } of fitted(changes)) {
    if (title === "Future ideas") text = withFutureIdeas(text, futureItems(f.body));
    else {
      const body = f.body === "" ? "None yet." : f.body;
      text = slot ? withSlot(text, title, slot, body) : withSection(text, title, body);
    }
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}

type Slot = NonNullable<ReturnType<typeof fitted>[number]["slot"]>;

/** One answer line of a brief section rewritten; the section added with only it when missing. */
function withSlot(text: string, title: string, slot: Slot, body: string): string {
  const one = plainAnswer(body);
  const range = headingRange(text, headingSlug(title));
  if (!range) {
    // No such section yet: add it with only this answer.
    const line = slot === "idea" ? one : `${SLOT_LINE[slot]}${one}`;
    return `${text.trimEnd()}\n\n## ${title}\n\n${line}\n`;
  }
  const lines = text.split("\n");
  if (slot === "idea") {
    // The idea is the section's first paragraph; the problem paragraph after it stays.
    let first = range.start;
    while (first < range.end && (lines[first] ?? "").trim() === "") first++;
    if (first < range.end) lines[first] = one;
    return lines.join("\n");
  }
  // The section exists but lacks the answer's line: leave it as it is.
  return replaceLine(lines, range.start, range.end, SLOT_LINE[slot], one) ? lines.join("\n") : text;
}

/** A whole brief section's body replaced, or the section added when missing. */
function withSection(text: string, title: string, body: string): string {
  const range = headingRange(text, headingSlug(title));
  if (!range) return `${text.trimEnd()}\n\n## ${title}\n\n${body}\n`;
  const lines = text.split("\n");
  const after = lines.slice(range.end);
  const rest = after.every((l) => l.trim() === "") ? [""] : ["", ...after];
  return [...lines.slice(0, range.start), "", body, ...rest].join("\n");
}
