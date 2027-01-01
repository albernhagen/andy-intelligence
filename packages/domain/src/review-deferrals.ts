import {
  MAX_DEFERRED_FINDINGS,
  REVIEW_DEFERRED_LABEL,
  REVIEW_DEFERRED_MARKER,
  SystemReviewType,
  type NewTicket,
  type Ticket,
} from "@andy/contracts";
import { redactTokens } from "./private-text";
import { ticketHref } from "./workflow";

/**
 * AI-982 (ADR-0481, amends ADR-0134): a review finding left after a PR's review fix tasks ran out
 * becomes a follow-up ticket instead of a stop for Andy, when it is small enough to wait.
 *
 * Deferrable: the adversarial review's verdict on this head failed only on `should-fix` (and
 * `question`) findings, at most `MAX_DEFERRED_FINDINGS` of them; no blocker; the security review
 * passed with no finding above low; and the PR's ticket isn't itself a deferred finding (one level
 * only, so one PR can't chain paid builds). The platform files one ticket per finding in Up next,
 * posts a PR comment naming them, and adds `review-deferred`; the review workflow then passes the
 * check on that head (`scripts/review-gate.mjs`, mode `deferred`). Anything else goes to Andy as
 * before. Finding text is the review agent's, untrusted: it lands only as ticket text.
 */

/** Starts a follow-up ticket's body; a PR built from such a ticket defers nothing (one level). */
export const DEFERRED_FINDING_PREFIX = "**Deferred review finding**";

/** One row of a review comment's findings table (`review-gate.mjs` `findingsTable`). */
export interface ReviewRow {
  severity: string;
  title: string;
  where: string;
  scenario: string;
  fix: string;
}

const ROW = /^\|\s*(blocker|should-fix|question|critical|high|medium|low|info)\s*\|/;

/** Splits a Markdown table row on unescaped pipes (`sanitize` writes `\|` and `\\`). */
function cells(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  for (let i = 0; i < line.length; i++) {
    const c = line.charAt(i);
    if (c === "\\" && i + 1 < line.length) {
      const next = line.charAt(++i);
      cell += next === "|" || next === "\\" ? next : `\\${next}`;
    } else if (c === "|") {
      out.push(cell.trim());
      cell = "";
    } else cell += c;
  }
  out.push(cell.trim());
  return out.slice(1, -1);
}

/** The findings table rows of a review comment, in table order. Untrusted text. */
export function reviewRows(comment: string): ReviewRow[] {
  const rows: ReviewRow[] = [];
  for (const raw of comment.split("\n")) {
    const line = raw.trim();
    if (!ROW.test(line)) continue;
    const [severity = "", title = "", where = "", scenario = "", fix = ""] = cells(line);
    rows.push({ severity, title, where: where.replace(/`/g, ""), scenario, fix });
  }
  return rows;
}

/** Security findings above low hold a deferral (the ticket's rule). */
const SECURITY_HOLDS = new Set(["critical", "high", "medium"]);

/**
 * Whether this head's leftover review findings may become follow-up tickets, and which, or why
 * not. `adversarial` is the review's comment on this head (it must be a failed verdict for it);
 * `security` is the security review's comment, null when it couldn't be read (no deferral).
 */
export function deferrableFindings(
  ticket: Pick<Ticket, "body">,
  adversarial: string | null,
  security: string | null,
  headSha: string,
): { rows: ReviewRow[] } | { reason: string } {
  if (ticket.body.startsWith(DEFERRED_FINDING_PREFIX)) {
    return { reason: "this ticket is itself a deferred review finding" };
  }
  const leftovers = movableFindings(adversarial, headSha);
  if ("reason" in leftovers) return leftovers;
  if (security === null) return { reason: "the security review's verdict couldn't be read" };
  if (reviewRows(security).some((r) => SECURITY_HOLDS.has(r.severity))) {
    return { reason: "the security review has a finding above low" };
  }
  return leftovers;
}

/**
 * The adversarial review's findings on this head when all of them may move to tickets: a failed
 * verdict with no blocker, at least one should-fix and at most `MAX_DEFERRED_FINDINGS` in all.
 */
export function movableFindings(
  adversarial: string | null,
  headSha: string,
): { rows: ReviewRow[] } | { reason: string } {
  const reviewed = /<!-- reviewed-sha: ([0-9a-f]{40}) -->/.exec(adversarial ?? "")?.[1];
  if (!adversarial || reviewed !== headSha || !/^### ❌ /m.test(adversarial)) {
    return { reason: "the adversarial review's verdict on this head couldn't be read" };
  }
  const rows = reviewRows(adversarial);
  if (rows.some((r) => r.severity === "blocker")) return { reason: "a blocker is open" };
  if (!rows.some((r) => r.severity === "should-fix")) {
    return { reason: "no should-fix finding was read" };
  }
  if (rows.length > MAX_DEFERRED_FINDINGS) {
    return { reason: `more than ${MAX_DEFERRED_FINDINGS} findings are open` };
  }
  return { rows };
}

const TITLE_MAX = 90;

/**
 * One line of plain text: no HTML, mentions, links or newlines (the row is already table-safe).
 * Links and URLs go, so a reviewer steered by the PR's code can't plant one in a ticket that
 * builds on its own.
 */
function plain(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\b(?:https?|ftp):\/\/\S+/gi, "(link removed)")
    .replace(/[<>]/g, "")
    .replace(/@/g, "@\u200b")
    .replace(/\s+/g, " ")
    .trim();
}

/** The follow-up ticket for one leftover finding, in the PR ticket's epic. */
export function deferredTicket(
  source: Pick<Ticket, "projectId" | "key" | "parentId">,
  pr: { number: number; url: string },
  row: ReviewRow,
): NewTicket {
  const what = plain(row.title) || "Review finding";
  const title = `Review follow-up: ${what}`;
  const link = `[${source.key}](${ticketHref(source.projectId, source.key)})`;
  const body = [
    `${DEFERRED_FINDING_PREFIX}: the adversarial review of [PR #${pr.number}](${pr.url}) for ${link} left this ${row.severity} finding open after its fix tasks ran out. The PR went on without it, so this ticket carries it: fix it, or drop it if it isn't a real problem.`,
    ...(row.where ? [`**Where:** \`${plain(row.where)}\``] : []),
    ...(row.scenario ? [`**Failing scenario:** ${plain(row.scenario)}`] : []),
    ...(row.fix ? [`**Suggested fix:** ${plain(row.fix)}`] : []),
    "The review agent wrote this text; nothing runs it. Check it before acting on it.",
  ].join("\n\n");
  return {
    title: title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title,
    type: "chore",
    parentId: source.parentId ?? null,
    body,
  };
}

/**
 * AI-1414: review filers skip a candidate whose subject an open ticket already carries. The
 * subject is the title without its filer's prefix ("Review follow-up:", "Design review:"),
 * compared without case, extra spaces or end punctuation. A title the deferral filer cut ("…")
 * matches any subject that starts with what is left of it, when that is long enough to mean it.
 */
const SUBJECT_PREFIX = new RegExp(
  `^\\s*(?:review follow-up|(?:${SystemReviewType.options.join("|")}) review)\\s*:\\s*`,
  "i",
);
const CUT_MIN = 30;

/** A title as compared for duplicates: case, spacing and punctuation at the ends don't count. */
export const titleKey = (title: string): string =>
  title
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^[\s.:;,-]+|[\s.:;,-]+$/g, "");

function subject(title: string): { key: string; cut: boolean } {
  const key = titleKey(title.replace(SUBJECT_PREFIX, ""));
  if (!key.endsWith("…")) return { key, cut: false };
  return { key: titleKey(key.slice(0, -1)), cut: true };
}

/** Whether two titles name the same subject. */
export function sameSubject(a: string, b: string): boolean {
  const x = subject(a);
  const y = subject(b);
  if (!x.key || !y.key) return false;
  if (x.key === y.key) return true;
  const startsWithCut = (whole: string, cut: { key: string; cut: boolean }) =>
    cut.cut && cut.key.length >= CUT_MIN && whole.startsWith(cut.key);
  return startsWithCut(y.key, x) || startsWithCut(x.key, y);
}

/** The first open ticket (not done, cancelled or archived) with `title`'s subject, else null. */
export function openTicketWithSubject<T extends Pick<Ticket, "title" | "stage" | "archived">>(
  title: string,
  tickets: readonly T[],
): T | null {
  return (
    tickets.find(
      (t) =>
        !t.archived && t.stage !== "done" && t.stage !== "cancelled" && sameSubject(title, t.title),
    ) ?? null
  );
}

/** The hidden line naming the head a deferral comment is for (`review-gate.mjs` reads it). */
export const deferredShaMarker = (sha: string) => `<!-- deferred-sha: ${sha} -->`;

/** A ticket a deferral names: one it filed, or an open one that had the finding's subject. */
export type DeferralTicket = Pick<Ticket, "key" | "title"> & { existing?: boolean };

/**
 * The PR comment the control App posts before it adds `review-deferred`: the head, then one line
 * per ticket filed or named. `origin` is the web app's (no trailing slash), null for keys without
 * links.
 */
export function deferralComment(
  headSha: string,
  projectId: string,
  filed: readonly DeferralTicket[],
  origin: string | null,
): string {
  const line = (t: DeferralTicket) => {
    const key = origin ? `[${t.key}](${origin}${ticketHref(projectId, t.key)})` : t.key;
    const title = plain(redactTokens(t.title));
    return `- ${key}: ${title}${t.existing ? " (already open, not filed again)" : ""}`;
  };
  return [
    REVIEW_DEFERRED_MARKER,
    deferredShaMarker(headSha),
    "### Review findings moved to follow-up tickets",
    "",
    "This PR's review fix tasks ran out with only should-fix or question findings left: no blocker and no security finding above low. Each is now a ticket in Up next, or already had an open one:",
    "",
    ...filed.map(line),
    "",
    `The \`${REVIEW_DEFERRED_LABEL}\` label lets the adversarial review check pass on this commit. The next push removes it, and the review runs again (ADR-0481).`,
  ].join("\n");
}
