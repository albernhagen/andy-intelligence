import type { EpicBreakdownProposal } from "@andy/contracts";

/**
 * Which drafted tickets each breakdown question changes (AI-526), so the epic page can show a
 * question on its tickets instead of in a list of its own. The agent's output schema has no field
 * for it (`platform/procedures/plan-epic.schema.json`), so the links are read from the question's
 * words: "ticket 8 (Bring the existing Go code up)", "tickets 3 Scaffold… and 4 Show…", "#2".
 *
 * Drafts number tickets from 0 (as `blockedBy` does) or from 1 (as the page shows them), so each
 * number is checked against the titles: the text after it picks the ticket whose title it starts
 * like. A number with no title next to it follows the convention the rest of the draft showed,
 * else the page's (from 1). Words after a number that start like neither of its titles (a wrong
 * number, or prose: "ticket 5 minutes") pick the ticket whose title they do start like, else no
 * ticket, so a doubtful link falls to "Whole epic" rather than the wrong ticket (AI-568).
 * Pure: the web and the MCP read the same links.
 *
 * Interim by design: these links are inferred from wording, and both surfaces say so. A structured
 * `tickets` field on the agent's question schema would replace this, but that schema and the
 * procedure are kept paths (Andy merges), so it waits for its own ticket.
 */

type Proposal = Pick<EpicBreakdownProposal, "tickets" | "questions">;

/**
 * One number a question names, and the words that follow it (often the title's start). `listed`:
 * a later number in a "tickets" list, which counts only when its words start like a title or it
 * has none ("tickets 3, 4 and 5"), so "(ticket 2 Alert, or 5 minutes)" names ticket 2 alone.
 */
type Mention = { n: number; after: string; listed: boolean };

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s/'_-]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);

/** How many leading words `after` shares with `title`. */
function overlap(after: string, title: string): number {
  const a = words(after);
  const t = words(title);
  let i = 0;
  while (i < a.length && i < t.length && a[i] === t[i]) i++;
  return i;
}

/**
 * A text up to its clause's end: a question mark, or a closing parenthesis that closes one opened
 * before the start ("(tickets 3 (Scaffold it) and 4 (Show it))" runs to the last one).
 */
function clauseFrom(rest: string): string {
  let depth = 0;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (c === "?") return rest.slice(0, i);
    if (c === "(") depth++;
    if (c === ")") {
      if (depth === 0) return rest.slice(0, i);
      depth--;
    }
  }
  return rest;
}

/**
 * The numbers a text names after "ticket", "tickets" or "#". After "tickets", later numbers
 * joined by a comma, "and", "or" or "&" count too, up to the clause's end (`clauseFrom`).
 */
export function ticketMentions(text: string): Mention[] {
  const out: Mention[] = [];
  const keyword = /(?:\btickets?\b|#)\s*(?=\d)/gi;
  for (const k of text.matchAll(keyword)) {
    const start = k.index + k[0].length;
    const clause = clauseFrom(text.slice(start));
    const numbers = [...clause.matchAll(/(?:^|,|\band\b|\bor\b|&)\s*(\d{1,3})\b/gi)];
    numbers.forEach((m, i) => {
      const from = m.index + m[0].length;
      const to = numbers[i + 1]?.index ?? clause.length;
      out.push({
        n: Number(m[1]),
        after: clause.slice(from, to).replace(/^\s*\(/, ""),
        listed: i > 0,
      });
    });
  }
  return out;
}

/** The fewest leading title words a title-less match must share: two, or the whole short title. */
const enough = (title: string) => Math.min(2, words(title).length);

/** The one ticket whose title `after` starts like (enough words, best overlap, no tie), or null. */
function byTitle(after: string, titles: string[]): number | null {
  let best: number | null = null;
  let bestOverlap = 0;
  let tie = false;
  for (const [i, title] of titles.entries()) {
    const o = overlap(after, title);
    if (o < enough(title) || o < bestOverlap) continue;
    tie = o === bestOverlap;
    best = i;
    bestOverlap = o;
  }
  return tie ? null : best;
}

/** For each question, in order: the 0-based indexes of the drafted tickets it names, sorted. */
export function breakdownQuestionTickets(proposal: Proposal): number[][] {
  const titles = proposal.tickets.map((t) => t.title);
  const count = titles.length;
  const mentions = proposal.questions.map((q) => {
    const inLine = ticketMentions(q.question);
    return inLine.length > 0 ? inLine : ticketMentions(q.context);
  });
  // Pass 1: what the titles say about the draft's convention.
  let zeroVotes = 0;
  let oneVotes = 0;
  for (const m of mentions.flat()) {
    const asZero = m.n < count ? overlap(m.after, titles[m.n] ?? "") : -1;
    const asOne = m.n >= 1 && m.n <= count ? overlap(m.after, titles[m.n - 1] ?? "") : -1;
    if (m.n === 0 || m.n === count) {
      if (m.n === 0) zeroVotes++;
      else oneVotes++;
    } else if (asZero > asOne) zeroVotes++;
    else if (asOne > asZero) oneVotes++;
  }
  const zeroBased = zeroVotes > oneVotes;
  // Pass 2: resolve each mention.
  return mentions.map((list) => {
    const picked = new Set<number>();
    for (const m of list) {
      const asZero = m.n < count ? overlap(m.after, titles[m.n] ?? "") : -1;
      const asOne = m.n >= 1 && m.n <= count ? overlap(m.after, titles[m.n - 1] ?? "") : -1;
      let index: number | null;
      const hasWords = words(m.after).length > 0;
      if (hasWords && asZero <= 0 && asOne <= 0) index = byTitle(m.after, titles);
      else if (asZero < 0 && asOne < 0) index = null;
      else if (asZero > asOne) index = m.n;
      else if (asOne > asZero) index = m.n - 1;
      else index = zeroBased ? m.n : m.n - 1;
      if (index !== null && index >= 0 && index < count) picked.add(index);
    }
    return [...picked].sort((a, b) => a - b);
  });
}

/**
 * Where the page shows each question (AI-526): under the first drafted ticket it names, or under
 * the whole epic (`null`) when it names none. `others` are the further tickets it also changes,
 * which show a link to it.
 */
export function breakdownQuestionPlacement(
  proposal: Proposal,
): { home: number | null; others: number[] }[] {
  return breakdownQuestionTickets(proposal).map((tickets) => ({
    home: tickets[0] ?? null,
    others: tickets.slice(1),
  }));
}
