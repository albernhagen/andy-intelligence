import {
  type PrWait,
  type PrWaits,
  type PullRequestLink,
  type Run,
  type RunStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { mergeHoldFor } from "./merge-hold-flags";
import { agentPrWait, prWaitOf, type PrJudgement } from "./pr-wait";
import { ProjectTickets } from "./ticket-snapshots";
import { pullRequestRef, waitingRun } from "./waiting-merges";

/**
 * What each in-review PR waits on (AI-549). A build agent's PR: what the merge gate recorded on
 * its agent task, no host read. A session's PR (the gate doesn't judge it): judged on read by
 * `judgeSession`, the same verdict as MCP `merge_pr` without merging, cached `JUDGE_TTL_MS` per
 * PR and at most `PR_WAITS_JUDGED_MAX` per read (ADR-0028, ADR-0191: reads are host calls).
 */

/** At most this many session PRs are judged per read; the rest say `not_judged`. */
export const PR_WAITS_JUDGED_MAX = 10;
/** How long a session PR's judgement is reused before the host is read again. */
export const JUDGE_TTL_MS = 2 * 60_000;
/** How long a failed judgement is reused, so a host outage isn't read on every poll. */
export const FAILURE_TTL_MS = 30_000;
/** Judgements kept per instance; the oldest go first. */
const JUDGE_CACHE_MAX = 200;

/** Judges a session PR without merging it; null when it isn't open or can't be read. */
export type SessionJudge = (
  projectId: string,
  repo: string,
  number: number,
) => Promise<Omit<PrJudgement, "source"> | null>;

/** What a judgement keeps: rebuilt into a `PrWait` for the ticket that asks. */
type Judged = Pick<PrWait, "kind" | "text" | "judgedAt">;

const cacheKey = (t: Ticket, pr: PullRequestLink) => `${t.projectId}\n${t.id}\n${pr.url}`;

const NOT_JUDGED = "not judged: more open PRs than one read judges";
const NOT_SESSION =
  "not judged: not a session's open PR, and no build task of this ticket opened it";

export class PrWaitReader {
  /** By project, ticket and PR (the verdict depends on the ticket's mode); words only. */
  private readonly judged = new Map<string, { at: number; words: Judged }>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "listTickets" | "getLatestPullRequest">,
    private readonly runs: Pick<RunStore, "listForTicket">,
    /** Null until the code host is connected: session PRs say `not_judged`. */
    private readonly judgeSession: SessionJudge | null,
    private readonly tickets: Pick<ProjectTickets, "list"> = new ProjectTickets(tracker),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The project's in-review PRs in board order, each with what it waits on. */
  async read(projectId: string): Promise<PrWaits> {
    const inReview = (await this.tickets.list(projectId)).filter(
      (t) => t.stage === "ready_for_review" && !t.archived && t.type !== "epic",
    );
    let budget = PR_WAITS_JUDGED_MAX;
    let truncated = false;
    const waits: PrWait[] = [];
    // In order, so the budget goes to the board's first cards.
    for (const t of inReview) {
      const found = await this.prOf(t);
      if (!found) continue;
      const { pr, run } = found;
      // Only a host read spends the budget; a cached answer (even a cached null) doesn't.
      if (!run && this.cached(cacheKey(t, pr)) === undefined) {
        if (budget === 0) {
          truncated = true;
          waits.push(this.wait(t, pr, { kind: "not_judged", text: NOT_JUDGED }, false, null));
          continue;
        }
        budget -= 1;
      }
      const wait = await this.waitOf(t, pr, run);
      if (wait) waits.push(wait);
    }
    return { waits, truncated };
  }

  /** One ticket's (MCP `status`, the ticket page); null outside Ready for review or with no open PR. */
  async forTicket(ticket: Ticket): Promise<PrWait | null> {
    if (ticket.stage !== "ready_for_review" || ticket.type === "epic") return null;
    const found = await this.prOf(ticket);
    return found ? this.waitOf(ticket, found.pr, found.run) : null;
  }

  /** The ticket's latest linked PR while open, and the build agent task that opened it, if any. */
  private async prOf(t: Ticket): Promise<{ pr: PullRequestLink; run: Run | null } | null> {
    const pr = await this.tracker.getLatestPullRequest(t.projectId, t.id);
    if (!pr || pr.state !== "open") return null;
    // AI-957: build runs only, as the inbox reads them.
    const runs = await this.runs.listForTicket(t.projectId, t.id, "build");
    const run = runs.find((r) => r.links.pullRequest === pr.url) ?? null;
    return { pr, run };
  }

  private async waitOf(t: Ticket, pr: PullRequestLink, run: Run | null): Promise<PrWait | null> {
    if (run) {
      const words = agentPrWait(run) ?? {
        kind: "not_judged" as const,
        text: "the merge check hasn't judged its latest head yet",
      };
      // AI-891: a PR only Andy merges is in Needs-you while its `merge_hold` flag stands.
      const inInbox = waitingRun([run]) !== null || mergeHoldFor(t, pr.number);
      return this.wait(t, pr, words, inInbox, null);
    }
    return this.session(t, pr);
  }

  private cached(key: string): Judged | undefined {
    const hit = this.judged.get(key);
    return hit && this.now().getTime() - hit.at < JUDGE_TTL_MS ? hit.words : undefined;
  }

  private async session(t: Ticket, pr: PullRequestLink): Promise<PrWait> {
    const key = cacheKey(t, pr);
    const hit = this.cached(key);
    if (hit !== undefined) return this.wait(t, pr, hit, false, hit.judgedAt);
    const ref = pullRequestRef(pr.url);
    if (!this.judgeSession || !ref) {
      return this.wait(
        t,
        pr,
        { kind: "not_judged", text: "not judged: no code host" },
        false,
        null,
      );
    }
    let words: Judged;
    const at = this.now();
    try {
      const j = await this.judgeSession(t.projectId, ref.repo, ref.number);
      // Null: closed since its link, or an agent branch with no build task of the ticket.
      words = j
        ? { ...prWaitOf({ ...j, source: "session" }), judgedAt: at.toISOString() }
        : { kind: "not_judged", text: NOT_SESSION, judgedAt: null };
    } catch (err) {
      console.error(
        JSON.stringify({
          severity: "WARNING",
          message: "pr wait: session PR judgement failed",
          pr: pr.url,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      // Cached briefly, so polls during a host outage don't each read again.
      words = { kind: "unknown", text: "couldn't be read", judgedAt: null };
      this.remember(key, at.getTime() - JUDGE_TTL_MS + FAILURE_TTL_MS, words);
      return this.wait(t, pr, words, false, null);
    }
    this.remember(key, at.getTime(), words);
    return this.wait(t, pr, words, false, words.judgedAt);
  }

  /** Keeps a judgement until `at + JUDGE_TTL_MS`; the oldest goes past `JUDGE_CACHE_MAX`. */
  private remember(key: string, at: number, words: Judged) {
    this.judged.delete(key);
    this.judged.set(key, { at, words });
    const oldest = this.judged.keys().next();
    if (this.judged.size > JUDGE_CACHE_MAX && !oldest.done) this.judged.delete(oldest.value);
  }

  private wait(
    t: Ticket,
    pr: PullRequestLink,
    words: Pick<PrWait, "kind" | "text">,
    inInbox: boolean,
    judgedAt: string | null,
  ): PrWait {
    return {
      projectId: t.projectId,
      ticketKey: t.key,
      prNumber: pr.number,
      prUrl: pr.url,
      kind: words.kind,
      text: words.text,
      inInbox,
      judgedAt,
    };
  }
}
