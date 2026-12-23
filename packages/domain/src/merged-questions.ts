import type { Question, Ticket } from "@andy/contracts";

/**
 * Merged questions (AI-1055): when sibling tickets of one epic each ask the same open question, the
 * inbox shows it once, on the ticket that asked it first, and one answer settles all of them.
 * "The same question" is an exact match after normalizing: the question line and the set of
 * options, compared without case, extra spaces or a closing "?", "." or ":". No model call: the
 * rule is cheap, the same on every reader (web, MCP, counts), and never merges two questions that
 * only look alike. Breakdown questions on an epic itself never merge (the epic is no sibling).
 */

/** Sibling questions one merged question holds at most besides its own; the rest stay apart. */
export const MERGED_SIBLINGS_MAX = 20;

/** What the rule reads of a question's ticket. */
export type MergeTicket = Pick<
  Ticket,
  "id" | "projectId" | "parentId" | "type" | "archived" | "stage"
>;

const norm = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\s?.:]+$/, "");

/** The match key of a question: its normalized line, then its normalized options, sorted. */
export function questionMatchKey(q: Pick<Question, "text" | "options">): string {
  return [norm(q.text), ...q.options.map(norm).sort()].join("\u0000");
}

/** A ticket whose questions may merge: under an epic, not an epic itself, not Done, Cancelled or archived. */
function merges(t: MergeTicket | undefined): t is MergeTicket & { parentId: string } {
  return (
    !!t?.parentId &&
    t.type !== "epic" &&
    !t.archived &&
    t.stage !== "done" &&
    t.stage !== "cancelled"
  );
}

const oldestFirst = (a: Question, b: Question) =>
  a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Groups open questions into merged ones. `alsoAsked`: per shown question, the sibling questions
 * folded into it (oldest first; only entries with at least one); `folded`: the ids of those
 * siblings, which the inbox doesn't list on their own. Each merged question holds one question per
 * ticket: a second match on the same ticket stays its own question.
 */
export function mergeSiblingQuestions(
  questions: readonly Question[],
  tickets: ReadonlyMap<string, MergeTicket>,
): { alsoAsked: Map<string, Question[]>; folded: Set<string> } {
  const groups = new Map<string, Question[]>();
  for (const q of questions) {
    const t = tickets.get(q.ticketId);
    if (q.status !== "open" || !merges(t) || t.projectId !== q.projectId) continue;
    const key = [q.projectId, t.parentId, questionMatchKey(q)].join("\u0001");
    groups.set(key, [...(groups.get(key) ?? []), q]);
  }
  const alsoAsked = new Map<string, Question[]>();
  const folded = new Set<string>();
  for (const group of groups.values()) {
    const [first, ...rest] = [...group].sort(oldestFirst);
    if (!first) continue;
    const seen = new Set([first.ticketId]);
    const siblings: Question[] = [];
    for (const q of rest) {
      if (seen.has(q.ticketId) || siblings.length >= MERGED_SIBLINGS_MAX) continue;
      seen.add(q.ticketId);
      siblings.push(q);
      folded.add(q.id);
    }
    if (siblings.length > 0) alsoAsked.set(first.id, siblings);
  }
  return { alsoAsked, folded };
}

/**
 * The other questions of the merged question `questionId` belongs to, whether it is the shown one
 * or a folded sibling; empty when it merges with none.
 */
export function siblingsOf(
  questionId: string,
  merged: ReturnType<typeof mergeSiblingQuestions>,
  questions: readonly Question[],
): Question[] {
  const own = merged.alsoAsked.get(questionId);
  if (own) return own;
  for (const [shownId, siblings] of merged.alsoAsked) {
    if (!siblings.some((q) => q.id === questionId)) continue;
    const shown = questions.find((q) => q.id === shownId);
    return [...(shown ? [shown] : []), ...siblings.filter((q) => q.id !== questionId)];
  }
  return [];
}
