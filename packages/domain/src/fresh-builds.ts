import {
  FIX_LIMITS,
  notFound,
  type CodeHost,
  type EventActor,
  type PullRequest,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { failedRequiredChecks, type FailedCheck } from "./ci-fix-runs";
import { DomainError } from "./errors";
import { FRESH_BUILD_LOG_CHARS, FRESH_BUILD_PREFIX, freshBuildUsed } from "./fresh-build-marks";
import { flagForAndy } from "./needs-you-reason";
import { linkedPullRequest } from "./linked-pull-request";
import { requireCan } from "./permissions";
import { repoOfPullRequestUrl } from "./pull-request-sweep";
import type { RunService } from "./runs";
import type { StartOutcome } from "./runs/shared";

/**
 * A fresh build for a PR whose fix tasks ran out (AI-866). A `fix_cap` flag used to say "fix the
 * branch by hand"; its button now closes the PR and starts one new build from the latest main,
 * with the end of each failed check's log as untrusted context. One per ticket: a ticket that
 * reaches `fix_cap` again stays with Andy, and its note says so.
 *
 * The context and the once-per-ticket mark are one system comment on the ticket's timeline
 * (`FRESH_BUILD_PREFIX`), written after the PR closes. Only a `system` comment counts, so a
 * person's comment can't spend or fake it.
 */

/** The comment: what happened, then the failed checks' log ends as a JSON block. */
export function freshBuildComment(
  number: number,
  failures: readonly FailedCheck[],
  reviews: readonly string[],
): string {
  const checks = failures.map((f) => ({
    name: f.name,
    logEnd: f.log === null ? "(no log available)" : f.log.slice(-FRESH_BUILD_LOG_CHARS),
  }));
  return [
    `${FRESH_BUILD_PREFIX} after PR #${number}'s fix tasks ran out: the PR is closed, and one new build starts from the latest main. It gets the failed checks' log ends below.`,
    ...(reviews.length > 0 ? [`Failed review checks: ${reviews.join(", ")}.`] : []),
    "",
    "```json",
    JSON.stringify(checks, null, 2),
    "```",
  ].join("\n");
}

type Host = Pick<
  CodeHost,
  "getPullRequest" | "listRequiredChecks" | "listHeadChecks" | "checkLog" | "closeProposal"
>;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "fresh-builds", ...fields }));
}

export class FreshBuilds {
  constructor(
    private readonly tracker: Pick<
      WorkTracker,
      "getProject" | "getTicket" | "listEvents" | "addComment" | "updateTicket"
    >,
    private readonly runs: Pick<RunService, "requestOrQueue">,
    /** Null when GitHub isn't connected: no PR can be closed. */
    private readonly host: Host | null,
  ) {}

  /**
   * The `fix_cap` button (Andy's, or Autopilot's once): closes the ticket's open PR, records the
   * failed checks' log ends, moves the ticket back to In progress out of Needs-you, and starts
   * (or queues) one build. Refused, with nothing changed, when the ticket isn't flagged
   * `fix_cap`, already had its fresh build, has no open PR, or the PR has commits besides the
   * App's (`closeProposal` never closes someone's own work).
   */
  async request(projectId: string, ticketId: string, actor: EventActor): Promise<StartOutcome> {
    requireCan(actor, "start_run", projectId);
    const host = this.host;
    if (!host) {
      throw new DomainError("executor_unavailable", "GitHub isn't connected: no PR can be closed");
    }
    const { ticket, repo, pr } = await this.target(host, projectId, ticketId);
    const { failures, reviews } = await this.failed(host, repo, pr);
    const closed = await host.closeProposal(
      repo,
      pr.number,
      pr.headSha,
      `Closed by andy-intelligence: fix tasks ran out on this PR, so ${ticket.key} gets one fresh build from main.`,
    );
    if (!closed) {
      throw new DomainError(
        "not_acceptable",
        `PR #${pr.number} has commits besides the App's or moved on: close it on GitHub, then start a build`,
      );
    }
    log("INFO", "PR closed for a fresh build", { ticket: ticket.key, pr: pr.number });
    await this.tracker.addComment(
      projectId,
      ticketId,
      freshBuildComment(pr.number, failures, reviews),
      "system",
    );
    await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: { needsAttention: false, needsYouReason: null },
        ...(ticket.stage === "ready_for_review"
          ? {
              stage: {
                to: "in_progress" as const,
                forced: false,
                reason: `PR #${pr.number} closed for a fresh build`,
              },
            }
          : {}),
      },
      "system",
    );
    try {
      return await this.runs.requestOrQueue(projectId, ticketId, "build", actor);
    } catch (err) {
      // The PR is closed already: say so, and leave the restart to Andy.
      await flagForAndy(
        this.tracker,
        ticket,
        "pr_closed",
        `Needs you: PR #${pr.number} was closed for a fresh build, but the build couldn't start (${String(err).slice(0, 200)}). Start a build again, move the ticket back to Backlog, or cancel it.`,
      );
      throw err;
    }
  }

  /**
   * The ticket, flagged `fix_cap` with its fresh build unspent, and its open PR; refused
   * otherwise, with nothing changed.
   */
  private async target(
    host: Host,
    projectId: string,
    ticketId: string,
  ): Promise<{ ticket: Ticket; repo: string; pr: PullRequest }> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) throw notFound("ticket", ticketId);
    if (!freshBuildFlag(ticket)) {
      throw new DomainError("not_acceptable", `${ticket.key} isn't waiting on used-up fix tasks`);
    }
    const events = await this.tracker.listEvents(projectId, ticketId);
    if (freshBuildUsed(events)) {
      throw new DomainError(
        "not_acceptable",
        `${ticket.key} already had its one fresh build: fix the PR's branch by hand or close it`,
      );
    }
    const link = linkedPullRequest(events, project.repos);
    const repo = link ? repoOfPullRequestUrl(link.url) : null;
    const pr = link && repo ? await host.getPullRequest(repo, link.number) : null;
    if (!repo || !pr || pr.state !== "open" || pr.url !== link?.url) {
      throw new DomainError("not_acceptable", `${ticket.key} has no open PR to close`);
    }
    return { ticket, repo, pr };
  }

  /** The PR head's failed CI checks with their log ends, and the failed review checks' names. */
  private async failed(
    host: Host,
    repo: string,
    pr: PullRequest,
  ): Promise<{ failures: FailedCheck[]; reviews: string[] }> {
    try {
      const [required, checks] = await Promise.all([
        host.listRequiredChecks(repo, pr.baseRef),
        host.listHeadChecks(repo, pr.headSha),
      ]);
      const { failed, reviewFailed } = failedRequiredChecks(required, checks);
      const failures: FailedCheck[] = [];
      for (const check of failed.slice(0, FIX_LIMITS.checks)) {
        const text =
          check.id == null
            ? null
            : await host.checkLog(repo, check.id, FRESH_BUILD_LOG_CHARS).catch(() => null);
        failures.push({ name: check.name, log: text });
      }
      return { failures, reviews: reviewFailed.map((c) => c.name) };
    } catch (err) {
      // Optional context: the fresh build still starts without it.
      log("WARNING", "failed checks unread", { pr: pr.number, error: String(err) });
      return { failures: [], reviews: [] };
    }
  }
}

/** The ticket fields `FreshBuilds` and Autopilot read off a `fix_cap` flag. */
export type FreshBuildTicket = Pick<
  Ticket,
  "id" | "needsAttention" | "archived" | "stage" | "needsYouReason"
>;

/** The ticket's open `fix_cap` flag, when the fresh build isn't spent; null otherwise. */
export function freshBuildFlag(ticket: FreshBuildTicket): { note: string } | null {
  if (!ticket.needsAttention || ticket.archived || ticket.stage === "cancelled") return null;
  const r = ticket.needsYouReason;
  return r?.kind === "system" && r.cause === "fix_cap" ? { note: r.note } : null;
}
