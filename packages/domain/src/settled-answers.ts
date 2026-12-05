import { SETTLED_ANSWERS_MAX, type Question, type SettledAnswer } from "@andy/contracts";

/**
 * Settled answers (AI-559): every decision Andy made in any earlier round of a draft, carried into
 * every redraft's prompt so it is never asked again. Before this, a redraft saw only the last
 * draft's answers, so MEDI-2's epic breakdown asked "where do the apps live" and "which framework"
 * again two rounds after Andy answered them.
 */

/**
 * At most this many characters of settled answers in all, measured as the escaped JSON a prompt
 * holds (`<` becomes `\u003c`), so a prompt stays well under `RUN_PROMPT_MAX` (reviews on PR 599).
 */
export const SETTLED_ANSWERS_CHARS_MAX = 20_000;

/** One entry's size as a prompt's escaped data block holds it. */
export const settledSize = (entry: SettledAnswer): number =>
  JSON.stringify(entry).replace(/</g, "\\u003c").length;

/** The prompt line every drafting step carries with its settled answers. */
export const SETTLED_ANSWERS_RULE =
  "Every entry under answers is a decision Andy already made, in this or an earlier draft: build it in, and never ask it again, reworded or narrowed. Ask only what no answer covers; if an answer conflicts with other text, follow the answer and say so in summary instead of asking.";

const key = (question: string) => question.trim().replace(/\s+/g, " ").toLowerCase();

/**
 * `older` then `newer`, one entry per question line (case and spacing ignored), the newer answer
 * winning and moving to the end; at most `SETTLED_ANSWERS_MAX` entries and
 * `SETTLED_ANSWERS_CHARS_MAX` characters, dropping the oldest.
 */
export function mergeSettled(
  ...lists: readonly (readonly SettledAnswer[] | null | undefined)[]
): SettledAnswer[] {
  const byKey = new Map<string, SettledAnswer>();
  for (const list of lists) {
    for (const entry of list ?? []) {
      const k = key(entry.question);
      byKey.delete(k);
      byKey.set(k, { question: entry.question, answer: entry.answer });
    }
  }
  const newestFirst = [...byKey.values()].slice(-SETTLED_ANSWERS_MAX).reverse();
  const kept: SettledAnswer[] = [];
  let chars = 0;
  for (const entry of newestFirst) {
    chars += settledSize(entry);
    if (chars > SETTLED_ANSWERS_CHARS_MAX) break;
    kept.push(entry);
  }
  return kept.reverse();
}

/** A ticket's answered questions, oldest answer first, as settled answers (same rules as above). */
export function settledFromQuestions(questions: readonly Question[]): SettledAnswer[] {
  const answered = questions
    .filter((q) => q.status === "answered" && q.answer)
    .sort((a, b) => (a.answeredAt ?? "").localeCompare(b.answeredAt ?? ""));
  return mergeSettled(answered.map((q) => ({ question: q.text, answer: q.answer ?? "" })));
}
