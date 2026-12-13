import { fitted, type Feeder } from "./brief-trim";
import { headingRange, headingSlug } from "./sections";

/**
 * The brief built from the Product page (AI-744): when a docs PR changes a section the brief
 * draws on, the same PR rewrites that part of `docs/product/brief.md`. A plain template, no model
 * call; each section's text is cut to the template's cap (`brief-trim.ts`). Vision and the brief's
 * heading stay as the brief has them.
 */

/** The brief with each fed section's body replaced from the pending changes; others untouched. */
export function buildBrief(base: string, changes: readonly Feeder[]): string {
  let text = base.replace(/\r\n/g, "\n");
  for (const { title, fit: f } of fitted(changes)) {
    const body = f.body === "" ? "None yet." : f.body;
    const range = headingRange(text, headingSlug(title));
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
