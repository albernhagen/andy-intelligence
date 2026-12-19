import { FUTURE_IDEAS_NOTE, plainAnswer } from "./brief";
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

/**
 * The brief with each fed section rewritten from the pending changes; others untouched. A page
 * section that owns one answer of a brief section rewrites only that answer's line, kept on one
 * line as the template writes it, so the brief still reads back as answers.
 */
export function buildBrief(base: string, changes: readonly Feeder[]): string {
  let text = base.replace(/\r\n/g, "\n");
  for (const { title, slot, fit: f } of fitted(changes)) {
    const said = f.body === "" ? "None yet." : f.body;
    const body = title === "Future ideas" ? `${FUTURE_IDEAS_NOTE}\n\n${said}` : said;
    const range = headingRange(text, headingSlug(title));
    if (slot && range) {
      const one = plainAnswer(body);
      const lines = text.split("\n");
      if (slot === "idea") {
        // The idea is the section's first paragraph; the problem paragraph after it stays.
        let first = range.start;
        while (first < range.end && (lines[first] ?? "").trim() === "") first++;
        if (first < range.end) {
          lines[first] = one;
          text = lines.join("\n");
          continue;
        }
      } else if (replaceLine(lines, range.start, range.end, SLOT_LINE[slot], one)) {
        text = lines.join("\n");
        continue;
      }
    }
    if (slot && !range) {
      // No such section yet: add it with only this answer.
      const line = slot === "idea" ? plainAnswer(body) : `${SLOT_LINE[slot]}${plainAnswer(body)}`;
      text = `${text.trimEnd()}\n\n## ${title}\n\n${line}\n`;
      continue;
    }
    if (slot) continue; // the section exists but lacks the answer's line: leave it as it is
    if (!range) {
      text = `${text.trimEnd()}\n\n## ${title}\n\n${body}\n`;
      continue;
    }
    const lines = text.split("\n");
    const after = lines.slice(range.end);
    const rest = after.every((l) => l.trim() === "") ? [""] : ["", ...after];
    text = [...lines.slice(0, range.start), "", body, ...rest].join("\n");
  }
  return text.endsWith("\n") ? text : `${text}\n`;
}
