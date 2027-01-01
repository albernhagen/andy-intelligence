import {
  WorkTrackerError,
  type CodeHost,
  type CodeHostEvent,
  type Project,
  type PullRequest,
  type Stage,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { closedForFreshBuild } from "./fresh-build-marks";
import type { FileLeases } from "./file-leases";
import { mergeHoldFor } from "./merge-hold-flags";
import type { PullRequestTarget } from "./stages";
import { syncFlagFor } from "./sync-flags";
import type { TicketService } from "./tickets";
import { VERIFYING_SWITCH, skipsVerifying, verifiesMerges } from "./verifying";
import { isSessionHeld } from "./worker";

/**
 * Tickets follow their pull requests (AI-14, AI-31, docs/architecture/workflow.md §4.1): opened
 * into the default branch → Ready for review from Backlog, Ready or In progress; merged into it →
 * Done from any open stage (ADR-0067), or Verifying when the Verifying switch is on, the project
 * deploys and the PR changed files that deploy (ADR-0114); closed unmerged → In progress +
 * Needs-you, unless another PR of the ticket is open (AI-1096). The ticket key
 * comes from the PR's head branch or the first line of its description (after any leading HTML
 * comments and "_Requested by …_" line, AI-450). PR text is untrusted
 * data: it only ever selects a ticket of the repo's own project; nothing in it is executed or
 * followed. PRs from forks are ignored: on a public repo anyone can open one. Epics only get the
 * link. Moves are by "system", one step at a time, never forced.
 */

/** A ticket key inside other text, e.g. "AI-14" in "ai-14/x", "AI-14-foo" or ".../t/AI-14". */
const KEY_IN_TEXT = /(?<![A-Za-z0-9])([A-Z][A-Z0-9]{0,9})-(\d{1,9})(?![A-Za-z0-9])/g;

/**
 * The first key in the head branch, then in the description's first line, whose prefix is the
 * project's key. Keys of other projects (or look-alikes such as "SHA-256") are skipped.
 */
export function ticketKeyFor(
  projectKey: string,
  pr: Pick<PullRequest, "headRef" | "bodyFirstLine">,
): string | null {
  for (const text of [pr.headRef, pr.bodyFirstLine]) {
    for (const [, prefix, number] of text.matchAll(KEY_IN_TEXT)) {
      if (prefix === projectKey) return `${prefix}-${number}`;
    }
  }
  return null;
}

export type PullRequestOutcome = "opened" | "merged" | "closed";

/** What a delivery means for the ticket, or null for actions that change nothing (edits, pushes). */
export function outcomeOf(
  action: string,
  pr: Pick<PullRequest, "state">,
): PullRequestOutcome | null {
  if (action === "closed") return pr.state === "merged" ? "merged" : "closed";
  if (["opened", "reopened", "ready_for_review"].includes(action) && pr.state === "open") {
    return "opened";
  }
  return null;
}

/**
 * Whether the ticket's Needs-you flag is a `merge_failed` about PR `number` (AI-578). Every
 * merge_failed note names its PR as "PR #<n>" first; a flag about another PR, or with another
 * cause, is not ours to clear.
 */
export function mergeFailedFor(
  ticket: Pick<Ticket, "needsAttention" | "needsYouReason">,
  number: number,
): boolean {
  const reason = ticket.needsYouReason;
  if (!ticket.needsAttention || reason?.kind !== "system" || reason.cause !== "merge_failed") {
    return false;
  }
  return /\bPR #(\d+)\b/.exec(reason.note)?.[1] === String(number);
}

export interface PullRequestTicketResult {
  /** "ignored" when the action changes nothing or no ticket matches. */
  result: "ignored" | "linked";
  reason?: "action" | "fork" | "no_key" | "no_ticket";
  ticket?: string;
  outcome?: PullRequestOutcome;
  /** Stages the ticket moved through, in order. */
  moves?: Stage[];
  flagged?: boolean;
  /**
   * Needs-you cleared: this PR, whose close had set it, is open again, or it merged and the flag
   * said it couldn't (AI-578) or that it conflicts with main (AI-786).
   */
  unflagged?: boolean;
  /** ADR numbers the ticket held that this merge or close released (AI-384). */
  releasedAdrs?: number[];
  /** The ticket's file lease, released by this merge or close (AI-847). */
  releasedLease?: boolean;
}

export interface PullRequestTicketsOptions {
  /** The system-wide Verifying switch (AI-181); defaults to `VERIFYING_SWITCH`. */
  verifying?: boolean;
  /** Reads a merged PR's changed files, to send docs- and infra-only merges straight to Done. */
  files?: Pick<CodeHost, "listChangedFiles">;
  /** AI-847 (ADR-0307): file leases, released when the ticket's PR merges or closes. */
  leases?: Pick<FileLeases, "release"> | null;
}

export class PullRequestTickets {
  private readonly verifying: boolean;

  constructor(
    private readonly tickets: TicketService,
    private readonly tracker: WorkTracker,
    private readonly options: PullRequestTicketsOptions = {},
  ) {
    this.verifying = options.verifying ?? VERIFYING_SWITCH;
  }

  /** Applies one recorded `pull_request` delivery. Replays never get here (CodeEventLog). */
  async apply(
    event: Extract<CodeHostEvent, { kind: "pull_request" }>,
    project: Project,
  ): Promise<PullRequestTicketResult> {
    const pr = event.pullRequest;
    const outcome = outcomeOf(event.action, pr);
    if (!outcome) return { result: "ignored", reason: "action" };
    if (pr.fromFork) return { result: "ignored", reason: "fork" };
    const key = ticketKeyFor(project.key, pr);
    if (!key) return { result: "ignored", reason: "no_key" };
    const ticket = await this.find(key);
    if (!ticket) return { result: "ignored", reason: "no_ticket", ticket: key };

    const flaggedByThisClose = outcome === "opened" && (await this.closedLast(ticket, pr.number));
    // AI-1096: an older PR closing while a replacement is open leaves the ticket as it is.
    const openOther =
      outcome === "closed" && pr.intoDefaultBranch
        ? await this.otherOpenPullRequest(ticket, pr.number)
        : null;
    const replaced = openOther !== null;
    await this.tracker.linkPullRequest(
      ticket.projectId,
      ticket.id,
      { number: pr.number, url: pr.url, state: pr.state, mergeSha: pr.mergeSha ?? null },
      "system",
    );
    // Record the close, then link the open PR again so it stays the ticket's latest link.
    if (openOther)
      await this.tracker.linkPullRequest(ticket.projectId, ticket.id, openOther, "system");
    const reason = `PR #${pr.number} ${outcome}: ${pr.url}`;
    // AI-866: a PR closed for a fresh build isn't rework: the fresh build holds the lease now.
    const fresh =
      outcome === "closed" &&
      closedForFreshBuild(await this.tracker.listEvents(ticket.projectId, ticket.id), pr.number);
    // Like ticket moves, only PRs into the default branch release (an epic-branch PR doesn't).
    const released =
      outcome !== "opened" && pr.intoDefaultBranch ? await this.releaseAdrHolds(ticket) : [];
    const leaseReleased =
      outcome !== "opened" && pr.intoDefaultBranch && !fresh
        ? await this.releaseLease(ticket)
        : false;
    const base = {
      result: "linked" as const,
      ticket: key,
      outcome,
      ...(released.length ? { releasedAdrs: released } : {}),
      ...(leaseReleased ? { releasedLease: true } : {}),
    };
    // An epic never runs, so a PR naming one is a mistake or a reference: link only.
    if (ticket.type === "epic") return { ...base, moves: [] };
    // Only PRs into the default branch move tickets (ADR-0056, ADR-0067); others only link.
    const follow = (to: PullRequestTarget, options?: { keepSession: boolean }) =>
      pr.intoDefaultBranch
        ? this.tickets.followPullRequest(ticket.projectId, ticket.id, to, reason, options)
        : Promise.resolve([]);

    switch (outcome) {
      case "opened": {
        const moves = pr.draft ? [] : await follow("ready_for_review");
        if (!flaggedByThisClose) return { ...base, moves };
        const after = await this.tickets.unflag(ticket.projectId, ticket.id, "system");
        return { ...base, moves, unflagged: !after.needsAttention };
      }
      case "merged": {
        // Done, or Verifying for a deploying project once the switch is on (ADR-0114).
        // AI-1267: a session's hold outlives this merge while another of its PRs is open.
        const keepSession =
          isSessionHeld(ticket) &&
          pr.intoDefaultBranch &&
          (await this.otherOpenPullRequest(ticket, pr.number)) !== null;
        const target = await this.mergeTarget(event.repo, pr.number, project);
        const moves = await follow(target, { keepSession });
        if (!pr.intoDefaultBranch) return { ...base, moves };
        // AI-578: a "couldn't merge" flag about this PR is stale once it merged; so is a
        // "conflicts with main" one (AI-786), and so is "only you merge it" (AI-891).
        const now = await this.tracker.getTicket(ticket.projectId, ticket.id);
        if (
          !now ||
          !(
            mergeFailedFor(now, pr.number) ||
            syncFlagFor(now, pr.number) ||
            mergeHoldFor(now, pr.number)
          )
        ) {
          return { ...base, moves };
        }
        const after = await this.tickets.unflag(ticket.projectId, ticket.id, "system");
        return { ...base, moves, unflagged: !after.needsAttention };
      }
      case "closed":
        if (fresh || replaced) return { ...base, moves: [], flagged: false };
        return this.rework(ticket, reason, base);
    }
  }

  /**
   * AI-384: a merged or closed PR frees the ADR numbers its ticket's sessions held. Never fails
   * the move: a hold left behind expires on its own.
   */
  private async releaseAdrHolds(ticket: Ticket): Promise<number[]> {
    try {
      return await this.tracker.releaseAdrHolds(ticket.projectId, ticket.key);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "ADR holds not released",
          component: "pull-requests",
          ticket: ticket.key,
          error: String(err),
        }),
      );
      return [];
    }
  }

  /**
   * AI-847: a merged or closed PR releases its ticket's file lease. Never fails the move: a
   * lease left behind expires on its own (`FILE_LEASE_MAX_AGE_MS`).
   */
  private async releaseLease(ticket: Ticket): Promise<boolean> {
    if (!this.options.leases) return false;
    try {
      return await this.options.leases.release(ticket.projectId, ticket.id);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "file lease not released",
          component: "pull-requests",
          ticket: ticket.key,
          error: String(err),
        }),
      );
      return false;
    }
  }

  /**
   * Where a merge moves the ticket. Files are read only when Verifying could apply; a failed or
   * missing read verifies, so a deploying change never skips the stage by accident.
   */
  private async mergeTarget(
    repo: string,
    number: number,
    project: Project,
  ): Promise<"verifying" | "done"> {
    if (!verifiesMerges(this.verifying, project)) return "done";
    // AI-1516: its workflow has its own path filters, so GitHub says later whether it ran
    // (`VerifyingChecks`), not these files.
    if (project.deployKind === "own-workflow") return "verifying";
    try {
      const files = await this.options.files?.listChangedFiles(repo, number);
      return files && skipsVerifying(files) ? "done" : "verifying";
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "changed files unread; the merge goes to Verifying",
          component: "pull-request-tickets",
          repo,
          number,
          error: String(err),
        }),
      );
      return "verifying";
    }
  }

  /**
   * Whether this PR's latest link on a flagged ticket is a close, i.e. the flag is ours to clear
   * on reopen. Flags from questions or runs are left alone.
   */
  private async closedLast(ticket: Ticket, prNumber: number): Promise<boolean> {
    if (!ticket.needsAttention) return false;
    const events = await this.tracker.listEvents(ticket.projectId, ticket.id);
    const last = events.findLast((e) => e.kind === "pr_linked" && e.data.number === prNumber);
    return last?.data.state === "closed";
  }

  /** AI-1096: the last link of an open PR other than `prNumber` on the ticket, if any. */
  private async otherOpenPullRequest(
    ticket: Ticket,
    prNumber: number,
  ): Promise<{ number: number; url: string; state: "open"; mergeSha: string | null } | null> {
    const events = await this.tracker.listEvents(ticket.projectId, ticket.id);
    const latest = new Map<number, Record<string, unknown>>();
    for (const e of events) {
      if (e.kind === "pr_linked") latest.set(Number(e.data.number), e.data);
    }
    for (const [number, data] of [...latest].reverse()) {
      if (number === prNumber || data.state !== "open") continue;
      const mergeSha = typeof data.mergeSha === "string" ? data.mergeSha : null;
      return { number, url: typeof data.url === "string" ? data.url : "", state: "open", mergeSha };
    }
    return null;
  }

  /** Closed unmerged: back to In progress (rework) and Needs-you, from review. */
  private async rework(
    ticket: Ticket,
    reason: string,
    base: PullRequestTicketResult,
  ): Promise<PullRequestTicketResult> {
    const rework = ticket.stage === "ready_for_review";
    if (!rework && ticket.stage !== "in_progress") return { ...base, moves: [], flagged: false };
    if (rework) {
      await this.tickets.move(ticket.projectId, ticket.id, "in_progress", "system", { reason });
    }
    await this.tickets.flag(ticket.projectId, ticket.id, "system", {
      cause: "pr_closed",
      note: `${reason}. Start a build again, move the ticket back to Backlog, or cancel it.`,
    });
    return { ...base, moves: rework ? ["in_progress"] : [], flagged: true };
  }

  private async find(key: string): Promise<Ticket | null> {
    try {
      return await this.tickets.findByKey(key);
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "not_found") return null;
      throw err;
    }
  }
}
