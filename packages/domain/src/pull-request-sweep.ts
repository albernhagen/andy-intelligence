import type {
  CodeHost,
  CodeHostEvent,
  Project,
  PullRequest,
  PullRequestLink,
  Stage,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { ticketKeyFor, type PullRequestTickets } from "./pull-requests";

/**
 * Tickets follow their PR when a merge or close delivery was missed (AI-537). A missed webhook
 * left AI-407 in Ready for review for a week after PR #480 merged. The sweep reads each open
 * ticket's latest linked PR; when the link still says open but GitHub says merged or closed, it
 * applies the same handling as the webhook (`PullRequestTickets.apply` with a `closed` action)
 * and adds a timeline comment naming the sweep. A settled link is re-read only when an earlier
 * move failed half-way (`needsCheck`), so a ticket that left Verifying on a failed verify task
 * stays where it is. One ticket's failure is logged and counted; the run goes on.
 *
 * Automatic: the webhook runs it for a project at most once an hour per instance, on any recorded
 * delivery from that project's repos (checks run on every push, so any active repo gets it).
 * Capped (ADR-0028, ADR-0191): at most `PR_SWEEP_MAX_LINKS` link reads and
 * `PR_SWEEP_MAX_PR_READS` GitHub reads per run, rotating through the candidates. A GitHub read
 * that fails changes nothing for that ticket and is logged. Done, Cancelled, Verifying, Backlog
 * and archived tickets and epics are never touched.
 */

/** Stages whose ticket may wait on a PR event: the ones a PR open or review leaves it in. */
export const PR_SWEEP_STAGES: readonly Stage[] = ["ready", "in_progress", "ready_for_review"];
/** Linked-PR reads (one Firestore query each) per run. */
export const PR_SWEEP_MAX_LINKS = 40;
/** GitHub PR reads per run. */
export const PR_SWEEP_MAX_PR_READS = 10;
/** One automatic run per project per instance in this window. */
export const PR_SWEEP_INTERVAL_MS = 60 * 60_000;

export interface PullRequestSweepResult {
  /** Linked PRs read from the store. */
  linksRead: number;
  /** PRs read from GitHub. */
  prsRead: number;
  /** Tickets the sweep moved or flagged, by key, with what GitHub showed. */
  applied: { ticket: string; pr: number; outcome: "merged" | "closed" }[];
  /** GitHub reads that failed or found no PR; nothing changed for those tickets. */
  failed: number;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "pull-request-sweep", ...fields }));
}

/** "owner/name" from a github.com PR URL, or null for anything else. */
export function repoOfPullRequestUrl(url: string): string | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/\d+$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}

/**
 * Whether a ticket's latest link is worth a GitHub read: still open (the missed event), or
 * settled while the ticket still sits where that event moves it from. `apply` writes the link
 * before the move, so a move that failed leaves a merged link on a Ready or Ready for review
 * ticket, or a closed link on a Ready for review one. A merged link on an In progress ticket is
 * a settled state (a failed verify task moves it back), so it is left alone. The sweep also
 * skips a settled link when the ticket moved after it (`movedSinceLink`).
 */
export function needsCheck(link: PullRequestLink["state"], stage: Stage): boolean {
  if (link === "open") return true;
  if (link === "merged") return stage === "ready" || stage === "ready_for_review";
  return stage === "ready_for_review";
}

export class PullRequestSweep {
  private readonly lastRun = new Map<string, number>();
  private readonly cursor = new Map<string, number>();

  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "listTickets" | "getLatestPullRequest" | "listEvents" | "addComment"
    >,
    private readonly host: Pick<CodeHost, "getPullRequest">,
    private readonly prTickets: Pick<PullRequestTickets, "apply">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The automatic trigger: sweeps unless this project swept within the interval. Never throws. */
  async maybeSweep(project: Project): Promise<PullRequestSweepResult | null> {
    const at = this.now().getTime();
    const last = this.lastRun.get(project.id);
    if (last !== undefined && at - last < PR_SWEEP_INTERVAL_MS) return null;
    this.lastRun.set(project.id, at);
    try {
      const result = await this.sweep(project);
      if (result.applied.length || result.failed) {
        log("INFO", "pull request sweep", { projectId: project.id, ...result });
      }
      return result;
    } catch (err) {
      log("WARNING", "pull request sweep failed", {
        projectId: project.id,
        error: String(err).slice(0, 300),
      });
      return null;
    }
  }

  async sweep(project: Project): Promise<PullRequestSweepResult> {
    const result: PullRequestSweepResult = { linksRead: 0, prsRead: 0, applied: [], failed: 0 };
    const candidates = (
      await Promise.all(
        PR_SWEEP_STAGES.map((stage) => this.tracker.listTickets(project.id, { stage })),
      )
    )
      .flat()
      .filter((t) => !t.archived && t.type !== "epic")
      .sort((a, b) => a.key.localeCompare(b.key));
    if (!candidates.length) return result;

    // Rotate so a cap never starves the same tickets run after run.
    const start = (this.cursor.get(project.id) ?? 0) % candidates.length;
    const repos = new Set(project.repos.map((r) => r.toLowerCase()));
    let i = 0;
    for (; i < candidates.length; i++) {
      if (result.linksRead >= PR_SWEEP_MAX_LINKS || result.prsRead >= PR_SWEEP_MAX_PR_READS) break;
      const ticket = candidates[(start + i) % candidates.length];
      if (!ticket) break;
      result.linksRead++;
      const link = await this.tracker.getLatestPullRequest(project.id, ticket.id);
      if (!link || !needsCheck(link.state, ticket.stage)) continue;
      // A settled link is retried only when nothing moved the ticket after it was written: a
      // later move (e.g. Andy's, back to Ready for follow-up work) is deliberate, never undone.
      if (link.state !== "open" && (await this.movedSinceLink(project.id, ticket.id))) continue;
      const repo = repoOfPullRequestUrl(link.url);
      if (!repo || !repos.has(repo.toLowerCase())) continue;
      result.prsRead++;
      const pr = await this.read(repo, link.number, ticket);
      if (!pr) {
        result.failed++;
        continue;
      }
      if (pr.state === "open") continue;
      // A link already settled is re-applied only for a merge or close into the default branch
      // (an epic-branch merge only links, so it would repeat every run).
      if (link.state !== "open" && !pr.intoDefaultBranch) continue;
      // The PR must still name this ticket, as the webhook would have read it.
      if (ticketKeyFor(project.key, pr) !== ticket.key) continue;
      const state = pr.state;
      try {
        if (await this.apply(project, repo, pr, state, ticket)) {
          result.applied.push({ ticket: ticket.key, pr: pr.number, outcome: state });
        }
      } catch (err) {
        // One ticket's failure never ends the run; the next run retries it (`needsCheck`).
        result.failed++;
        log("WARNING", "pull request sweep couldn't apply", {
          ticket: ticket.key,
          number: pr.number,
          error: String(err).slice(0, 300),
        });
      }
    }
    this.cursor.set(project.id, start + i);
    return result;
  }

  /** Whether the ticket's stage changed after its latest `pr_linked` event. */
  private async movedSinceLink(projectId: string, ticketId: string): Promise<boolean> {
    const events = await this.tracker.listEvents(projectId, ticketId);
    const linked = events.findLastIndex((e) => e.kind === "pr_linked");
    return events.slice(linked + 1).some((e) => e.kind === "stage_changed");
  }

  /** The PR from GitHub, or null (logged) when it can't be read: nothing changes then. */
  private async read(repo: string, number: number, ticket: Ticket): Promise<PullRequest | null> {
    try {
      const pr = await this.host.getPullRequest(repo, number);
      if (!pr)
        log("WARNING", "pull request sweep found no PR", { repo, number, ticket: ticket.key });
      return pr;
    } catch (err) {
      log("WARNING", "pull request sweep couldn't read GitHub", {
        repo,
        number,
        ticket: ticket.key,
        error: String(err).slice(0, 300),
      });
      return null;
    }
  }

  private async apply(
    project: Project,
    repo: string,
    pr: PullRequest,
    state: "merged" | "closed",
    ticket: Ticket,
  ): Promise<boolean> {
    const event: Extract<CodeHostEvent, { kind: "pull_request" }> = {
      kind: "pull_request",
      deliveryId: `pr-sweep-${pr.number}`,
      projectId: project.id,
      repo,
      action: "closed",
      receivedAt: this.now().toISOString(),
      pullRequest: pr,
    };
    const outcome = await this.prTickets.apply(event, project);
    if (outcome.result !== "linked") return false;
    const moves = outcome.moves?.length ? ` Moved to ${outcome.moves.join(" → ")}.` : "";
    await this.tracker.addComment(
      project.id,
      ticket.id,
      `PR sweep: GitHub shows PR #${pr.number} ${state}, but its webhook never arrived here, so the sweep applied the same handling.${moves}`,
      "system",
    );
    return true;
  }
}
