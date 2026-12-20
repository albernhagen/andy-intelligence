import type { CodeHost, Project, PullRequest, Ticket, WorkTracker } from "@andy/contracts";
import { ticketKeyFor } from "./pull-requests";
import { clearSyncFlag, noLongerConflicts, syncFlagFor } from "./sync-flags";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "sync-flags", ...fields }));
}

/** Clears stale update-from-main flags (AI-786) for `SyncRuns`' ticks and PR pushes. */
export class SyncFlags {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "updateTicket" | "addComment" | "listQuestions" | "getTicketByKey" | "getLatestPullRequest"
    >,
    private readonly host: Pick<CodeHost, "getPullRequest" | "headContains"> | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * A push to an open PR (GitHub's `synchronize`). When the PR's ticket carries an
   * update-from-main flag about it, one PR read checks whether it still conflicts, and a clean PR
   * drops the flag at once, not at the next tick. Nothing is read for any other PR. Never throws.
   */
  async prPushed(project: Project, repo: string, event: PullRequest): Promise<boolean> {
    if (!this.host || event.state !== "open" || event.fromFork) return false;
    try {
      const key = ticketKeyFor(project.key, event);
      const ticket = key ? await this.tracker.getTicketByKey(project.id, key) : null;
      if (!ticket || !syncFlagFor(ticket, event.number)) return false;
      // The ticket's own PR only: a PR naming another ticket's key can't clear its flag.
      const linked = await this.tracker.getLatestPullRequest(project.id, ticket.id);
      if (linked?.number !== event.number || linked.url !== event.url) return false;
      const pr = await this.host.getPullRequest(repo, event.number);
      if (!pr || pr.url !== event.url) return false;
      const contains =
        pr.conflicts == null ? await this.host.headContains(repo, pr.headSha, pr.baseRef) : null;
      if (!noLongerConflicts(pr, contains)) return false;
      return await this.clear(ticket, pr.number);
    } catch (err) {
      log("ERROR", "flag check after a push failed", {
        projectId: project.id,
        pr: event.number,
        error: String(err),
      });
      return false;
    }
  }

  /**
   * Clears the ticket's stale flag about PR `number`, if it has one; logs, never throws.
   * `capReset` (AI-866): only a `sync_cap` flag, because its update from main started again.
   */
  async clear(ticket: Ticket, number: number, capReset = false): Promise<boolean> {
    try {
      const cleared = await clearSyncFlag(this.tracker, ticket, number, this.now(), capReset);
      if (cleared) log("INFO", "stale flag cleared", { ticket: ticket.key, pr: number });
      return cleared;
    } catch (err) {
      log("WARNING", "stale flag not cleared", { ticket: ticket.key, error: String(err) });
      return false;
    }
  }
}
