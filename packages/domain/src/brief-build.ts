import { BRIEF_LIST_ITEMS, FUTURE_IDEAS_MAX_WORDS } from "@andy/contracts";
import { countWords, FUTURE_IDEAS_NOTE, plainAnswer } from "./brief-render";
import { cutAtSentence, fitted, LIST_MARK, type Feeder } from "./brief-trim";
import { headingRange, headingSlug } from "./sections";

/**
 * The brief built from the Product page (AI-744): when a docs PR changes a section the brief
 * draws on, the same PR rewrites that part of `docs/product/brief.md`. A plain template, no model
 * call; each section's text is cut to the template's cap (`brief-trim.ts`). Vision and the brief's
 * heading stay as the brief has them. AI-1304: a brief answer that already has text is kept when
 * the section's text is over the cap or is a first-fill draft, so a cut copy never replaces it.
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
    .map((l) => l.replace(LIST_MARK, "").trim())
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
    // An idea that doesn't fit keeps its whole sentences, and ends the list (AI-1304).
    const one = plainAnswer(item);
    const fits = countWords(one) <= room - 1;
    const text = fits ? one : cutAtSentence(one, room - 1);
    if (text !== "") {
      out.push(`- ${text}`);
      room -= countWords(text) + 1;
    }
    if (!fits) break;
  }
  if (out.length === 0) return `${base}\n`;
  const bullets = out.join("\n");
  return `${base}\n\n## Future ideas\n\n${FUTURE_IDEAS_NOTE}\n\n${bullets}\n`;
}

/** What a build kept: brief answers left as they were, named as `briefKeptLabel` writes them. */
export interface BriefBuild {
  text: string;
  kept: string[];
}

/**
 * The brief with each fed section rewritten from the pending changes; others untouched. A page
 * section that owns one answer of a brief section rewrites only that answer's line, kept on one
 * line as the template writes it, so the brief still reads back as answers. An answer with text
 * stays when its section is over the cap or is a first-fill draft (AI-1304), and is named in `kept`.
 */
export function buildBriefReport(base: string, changes: readonly Feeder[]): BriefBuild {
  let text = base.replace(/\r\n/g, "\n");
  const kept: string[] = [];
  for (const { title, slot, fit: f, source } of fitted(changes)) {
    // Over the cap with not even one whole sentence that fits: an empty body would write
    // "None yet." for a section that has text, so the brief keeps whatever it has.
    const nothingFits = f.trimmed && f.body === "";
    if (
      nothingFits ||
      ((f.trimmed || source === "first_fill") && hasAnswer(answerOf(text, title, slot)))
    ) {
      kept.push(briefKeptLabel(title, slot));
      continue;
    }
    if (title === "Future ideas") text = withFutureIdeas(text, futureItems(f.body));
    else {
      const body = f.body === "" ? "None yet." : f.body;
      text = slot ? withSlot(text, title, slot, body) : withSection(text, title, body);
    }
  }
  return { text: text.endsWith("\n") ? text : `${text}\n`, kept };
}

/** `buildBriefReport`'s text alone. */
export const buildBrief = (base: string, changes: readonly Feeder[]): string =>
  buildBriefReport(base, changes).text;

const SLOT_NAME: Record<Slot, string> = {
  idea: "Idea",
  users: "Users",
  constraints: "Constraints",
};

/** A kept answer's name in the PR description: the section, and the answer line when it owns one. */
function briefKeptLabel(title: string, slot: Slot | undefined): string {
  return slot && SLOT_NAME[slot] !== title ? `${title} (${SLOT_NAME[slot]})` : title;
}

/** An answer with text: not blank and not the template's `None yet.` placeholder. */
const hasAnswer = (text: string) => !/^(none yet\.?)?$/i.test(plainAnswer(text));

/** The brief's current answer for a fed section or answer line; "" when it has none. */
function answerOf(text: string, title: string, slot: Slot | undefined): string {
  const range = headingRange(text, headingSlug(title));
  if (!range) return "";
  const all = text.split("\n");
  if (slot === "idea") {
    const para = firstParagraph(all, range.start, range.end);
    return para ? all.slice(para.from, para.to).join(" ") : "";
  }
  const lines = all.slice(range.start, range.end);
  if (slot)
    return lines.find((l) => l.startsWith(SLOT_LINE[slot]))?.slice(SLOT_LINE[slot].length) ?? "";
  const body = lines.join("\n");
  return title === "Future ideas" ? body.replace(FUTURE_IDEAS_NOTE, "") : body;
}

/** The first paragraph in `lines[start, end)`: its first line and the line after its last. */
function firstParagraph(lines: readonly string[], start: number, end: number) {
  let from = start;
  while (from < end && (lines[from] ?? "").trim() === "") from++;
  if (from >= end) return null;
  let to = from + 1;
  while (to < end && (lines[to] ?? "").trim() !== "") to++;
  return { from, to };
}

/**
 * A section's text as one answer line: list marks dropped, items joined by `; ` unless one already
 * ends in punctuation (AI-1304: no `- ` left mid-line), then made plain.
 */
function oneLine(body: string): string {
  let out = "";
  for (const raw of body.split("\n")) {
    const item = LIST_MARK.test(raw);
    const line = raw.replace(LIST_MARK, "").trim();
    if (line === "") continue;
    const ended = /[.!?:;]["'\u2019\u201d)\]*_]*$/.test(out);
    out = out === "" ? line : `${out}${item && !ended ? ";" : ""} ${line}`;
  }
  return plainAnswer(out);
}

const NOTE_PREFIX = "Brief left as it was: ";
const NOTE_LINE = /\n\nBrief left as it was: [^\n]*/;

/**
 * The docs PR description with its brief note set: the brief answers the PR kept, at the end of the
 * Summary section; no note when it kept none. Idempotent, so every send can rewrite it.
 */
export function withBriefKeptNote(body: string, kept: readonly string[]): string {
  const bare = body.replace(NOTE_LINE, "");
  if (kept.length === 0) return bare;
  const note = `\n\n${NOTE_PREFIX}${kept.join(", ")}. Their page text is a first draft or over the brief's word cap, so the brief keeps its own answer; edit the brief to change it.`;
  const at = bare.indexOf("\n\n## ", bare.indexOf("## Summary") + 1);
  return at < 0 ? `${bare}${note}` : `${bare.slice(0, at)}${note}${bare.slice(at)}`;
}

type Slot = NonNullable<ReturnType<typeof fitted>[number]["slot"]>;

/** One answer line of a brief section rewritten; the section added with only it when missing. */
function withSlot(text: string, title: string, slot: Slot, body: string): string {
  const one = oneLine(body);
  const range = headingRange(text, headingSlug(title));
  if (!range) {
    // No such section yet: add it with only this answer.
    const line = slot === "idea" ? one : `${SLOT_LINE[slot]}${one}`;
    return `${text.trimEnd()}\n\n## ${title}\n\n${line}\n`;
  }
  const lines = text.split("\n");
  if (slot === "idea") {
    // The idea is the section's first paragraph, all its lines; the problem paragraph after it stays.
    const para = firstParagraph(lines, range.start, range.end);
    if (!para) return text;
    lines.splice(para.from, para.to - para.from, one);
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
