import type {
  CodeHost,
  HeadCheck,
  NewTicket,
  PrFixState,
  PullRequest,
  Run,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import {
  deferralComment,
  deferrableFindings,
  deferredTicket,
  openTicketWithSubject,
  type DeferralTicket,
  type ReviewRow,
} from "./review-deferrals";
import type { ReviewOverrides } from "./review-overrides";

/** A random claim id; `crypto` is global in Node and browsers (the web app bundles this package). */
const randomUUID = () => globalThis.crypto.randomUUID();

/**
 * AI-982 (ADR-0481): the fix loop's deferral step. Given a head whose review fix tasks are spent
 * and whose only failed check is the adversarial review, it either moves the leftover findings to
 * follow-up tickets in Up next and labels the PR `review-deferred`, or says why not, for Andy's
 * note. Once per head: the claim on the build run's `prFix.deferral` is written first and read
 * back, so a second instance (Cloud Run runs two) backs off instead of filing twice.
 */

/** How long a deferred head may wait for its labelled review run before Andy hears of it. */
export const DEFERRAL_WAIT_MS = 30 * 60_000;

/** A head the fix loop looks at to defer or flag. */
export interface DeferralLook {
  repo: string;
  pr: PullRequest;
  run: Run;
  ticket: Ticket;
  reviewFailed: readonly HeadCheck[];
}

export interface DeferralInput {
  create: (projectId: string, input: NewTicket) => Promise<Ticket>;
  origin: string | null;
  host: Pick<CodeHost, "markReviewDeferred">;
  tracker: Pick<WorkTracker, "addComment" | "listTickets">;
  now: () => Date;
  repo: string;
  pr: Pick<PullRequest, "number" | "headSha" | "url">;
  ticket: Ticket;
  /** The failed review checks on the head. */
  reviewFailed: readonly HeadCheck[];
  /** The build run's PR fix state as the caller read it. */
  state: PrFixState;
  /** A review check's comment on the PR, null when unread. */
  readReview: (check: string) => Promise<string | null>;
  /** The build run's PR fix state as stored now (the claim's read-back). */
  stored: () => Promise<PrFixState | null>;
  setState: (patch: Partial<PrFixState>) => Promise<void>;
  /**
   * AI-1519: records the move for a review from the default branch, once every ticket is filed.
   * False: the stored reviews no longer allow it (a second review started meanwhile).
   */
  moved?: (tickets: string[]) => Promise<boolean>;
}

/** AI-1519: a commit's reviews from the default branch, and the record of a move. */
export type StoredReviews = Pick<ReviewOverrides, "leftoversOn" | "findingsMoved">;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "review-deferrals", ...fields }));
}

const not = (why: string) => ` Not moved to follow-up tickets: ${why}.`;

/**
 * True when the findings moved (or a move on this head is under way); otherwise a sentence for
 * Andy's `fix_cap` note saying why they didn't. Never throws.
 */
export async function deferLeftovers(input: DeferralInput): Promise<true | string> {
  const { pr, ticket, state } = input;
  try {
    const done = state.deferral;
    if (done?.headSha === pr.headSha) return afterDeferral(input, done);
    // The cap is per PR (ADR-0481): a later head's findings are Andy's.
    if (done)
      return not(`this PR already moved findings to ${done.tickets.join(", ") || "tickets"}`);
    if (input.reviewFailed.some((c) => c.name !== "adversarial-review")) {
      return not("the security review failed too");
    }
    const [adversarial, security] = await Promise.all([
      input.readReview("adversarial-review"),
      input.readReview("security-review"),
    ]);
    const verdict = deferrableFindings(ticket, adversarial, security, pr.headSha);
    if ("reason" in verdict) return not(verdict.reason);
    return await file(input, verdict.rows);
  } catch (err) {
    log("ERROR", "review deferral failed", { ticket: ticket.key, error: String(err) });
    return not("the platform hit an error");
  }
}

/**
 * AI-1519 (ADR-0759): the same move for a PR reviewed from the default branch. The findings come
 * from the control plane's stored verdicts, never from a comment. Never throws.
 */
export async function deferFromMain(
  stored: StoredReviews,
  input: Omit<DeferralInput, "readReview" | "moved">,
): Promise<true | string> {
  const { repo, pr, ticket } = input;
  try {
    const texts = await stored.leftoversOn(ticket.projectId, repo, pr);
    if (!texts && !input.state.deferral) {
      return not("the stored reviews of this commit don't allow it");
    }
    return await deferLeftovers({
      ...input,
      readReview: (check) =>
        Promise.resolve(
          (check === "adversarial-review" ? texts?.adversarial : texts?.security) ?? null,
        ),
      moved: (tickets) => stored.findingsMoved(ticket.projectId, repo, pr, tickets),
    });
  } catch (err) {
    log("WARNING", "stored reviews not read", { pr: pr.number, error: String(err) });
    return not("the stored reviews couldn't be read");
  }
}

/** This head was deferred already: wait for its labelled review run, or tell Andy it failed. */
function afterDeferral(
  input: DeferralInput,
  done: NonNullable<PrFixState["deferral"]>,
): true | string {
  const at = Date.parse(done.at);
  // A verdict newer than the deferral still failed: the labelled run didn't pass.
  if (input.reviewFailed.some((c) => Date.parse(c.completedAt ?? "") > at)) {
    return ` The review still failed after its findings moved to ${done.tickets.join(", ") || "follow-up tickets"}.`;
  }
  if (input.now().getTime() - at < DEFERRAL_WAIT_MS) return true;
  return " The review didn't run again after its findings moved to follow-up tickets.";
}

/**
 * Whether an open ticket with a finding's subject will act on it: a follow-up this filer made, or
 * a ticket in Up next or further on. A look-alike in Ideas or Backlog may never be built.
 */
function tracksFinding(t: Pick<Ticket, "title" | "stage" | "upNextRank">): boolean {
  if (/^\s*review follow-up\s*:/i.test(t.title)) return true;
  return t.stage !== "backlog" || (t.upNextRank ?? null) !== null;
}

/** Claims the head, files a ticket per row, comments and labels the PR. */
async function file(input: DeferralInput, rows: readonly ReviewRow[]): Promise<true | string> {
  const { pr, ticket, repo } = input;
  const at = input.now().toISOString();
  const token = randomUUID();
  // AI-1414: a finding whose subject an open ticket carries (filed earlier, by another PR, or by
  // this loop) names that ticket instead of filing a duplicate. Read before the claim, so a failed
  // read leaves the head unclaimed; the PR's own ticket doesn't count (it closes with the PR).
  // Only a ticket that will act on the finding counts: one this filer made, or one queued.
  const known = (await input.tracker.listTickets(ticket.projectId)).filter(
    (t) => t.id !== ticket.id && tracksFinding(t),
  );
  await input.setState({ deferral: { headSha: pr.headSha, at, token, tickets: [] } });
  if ((await input.stored())?.deferral?.token !== token) return true; // another instance has it

  const named: DeferralTicket[] = [];
  let failed = 0;
  for (const row of rows) {
    const next = deferredTicket(ticket, pr, row);
    const match = openTicketWithSubject(next.title, known);
    if (match) {
      log("INFO", "deferred finding not filed: an open ticket has its subject", {
        ticket: ticket.key,
        pr: pr.number,
        match: match.key,
      });
      if (!named.some((t) => t.key === match.key))
        named.push({ key: match.key, title: match.title, existing: true });
      continue;
    }
    try {
      const made = await input.create(ticket.projectId, next);
      known.push(made);
      named.push(made);
    } catch (err) {
      failed++;
      log("ERROR", "deferred finding ticket not filed", {
        ticket: ticket.key,
        pr: pr.number,
        error: String(err),
      });
    }
  }
  const keys = named.map((t) => t.key);
  if (failed > 0) {
    const some = keys.length > 0 ? `filed ${keys.join(", ")} but ` : "";
    return not(`${some}couldn't file a ticket for every finding`);
  }
  // Only that record passes a check from the default branch, so nothing says it passes without it.
  const recorded = await (input.moved?.(keys) ?? Promise.resolve(true)).catch((err: unknown) => {
    log("ERROR", "moved findings not recorded", { pr: pr.number, error: String(err) });
    return false;
  });
  if (!recorded) {
    return not(`filed ${keys.join(", ")} but couldn't record the move, so the check still fails`);
  }
  const comment = deferralComment(pr.headSha, ticket.projectId, named, input.origin);
  const labelled = await input.host.markReviewDeferred(repo, pr.number, comment).catch((err) => {
    log("ERROR", "review-deferred label not added", { pr: pr.number, error: String(err) });
    return false;
  });
  if (!labelled) return not(`filed ${keys.join(", ")} but couldn't label the PR`);
  await input.setState({ deferral: { headSha: pr.headSha, at, token, tickets: keys } });
  await input.tracker.addComment(
    ticket.projectId,
    ticket.id,
    `The review fix tasks on PR #${pr.number} are spent and only should-fix or question findings were left, so they moved to follow-up tickets in Up next: ${keys.join(", ")}. The adversarial review check passes on this commit with the \`review-deferred\` label (ADR-0481).`,
    "system",
  );
  log("INFO", "review findings deferred", { ticket: ticket.key, pr: pr.number, tickets: keys });
  return true;
}
