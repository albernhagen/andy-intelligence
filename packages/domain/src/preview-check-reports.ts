// Preview deploy reports (AI-879, ADR-0458): `preview.yml` tells the control plane a PR's preview
// is up; an agent PR's ticket gets one preview-check request for that head, under the usual caps.
import type {
  CodeHost,
  PreviewDeployReport,
  Project,
  RunStore,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { flagForAndy } from "./needs-you-reason";
import {
  agentBuiltPr,
  previewCapNote,
  previewPrRefusal,
  previewRequestFor,
  previewTargetOf,
} from "./preview-checks";
import { ticketKeyFor } from "./pull-requests";

function log(severity: "INFO" | "WARNING", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "preview-checks", ...fields }));
}

/** What a report did: ignored (and why), a check started or held, or the head's checks used up. */
export type PreviewReportOutcome =
  | { outcome: "ignored"; reason: string }
  | { outcome: "started"; runId: string }
  | { outcome: "held"; reason: string }
  | { outcome: "capped" };

export interface PreviewCheckReportDeps {
  tracker: Pick<WorkTracker, "getTicketByKey" | "updateTicket" | "addComment">;
  runs: Pick<RunStore, "listForTicket">;
  /** `setPullRequestDraft` (AI-881): the PR is held as draft while its preview check runs. */
  codeHost: Pick<CodeHost, "getPullRequest" | "setPullRequestDraft">;
  /** The run service's start (`RunService.previewCheckTicket`). */
  starts: {
    previewCheckTicket(
      projectId: string,
      ticketId: string,
    ): Promise<{ started: { id: string } | null; waiting: string | null; skipped: string | null }>;
  };
  now?: () => Date;
}

/**
 * Acts on one preview deploy report. The report is untrusted (the PR's own branch can change the
 * workflow), so it starts a check only when the URL is that PR's tagged preview, the code host
 * says the PR is open, same-repo and at the reported head, and the PR's ticket had an agent
 * build that opened it. A human's PR, a fork, an older head or a project without that PR starts
 * nothing. A newer head replaces the ticket's request (a check still waiting for the old head is
 * dropped); a head with `PREVIEW_CHECKS_PER_HEAD` checks flags the ticket once.
 */
export class PreviewCheckReports {
  private readonly now: () => Date;

  constructor(private readonly deps: PreviewCheckReportDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** `repo`: the repository the reporting run's token names, not the body's word. */
  async reported(
    project: Project,
    repo: string,
    report: PreviewDeployReport,
  ): Promise<PreviewReportOutcome> {
    const found = await this.agentTicket(project, repo, report);
    if (typeof found === "string") {
      log("INFO", "preview report ignored", { project: project.key, pr: report.pr, why: found });
      return { outcome: "ignored", reason: found };
    }
    const { ticket, target, draft } = found;
    const { request, action } = previewRequestFor(ticket.previewCheck, target, this.now());
    if (action === "capped") return { outcome: "capped" };
    // Already flagged for something else: leave this head unflagged, so a later report flags it.
    if (action === "flag" && ticket.needsAttention) return { outcome: "capped" };
    await this.deps.tracker.updateTicket(
      project.id,
      ticket.id,
      { fields: { previewCheck: request } },
      "system",
    );
    if (action === "flag") {
      await flagForAndy(
        this.deps.tracker,
        ticket,
        "preview_check_cap",
        previewCapNote(target),
        this.now(),
      );
      return { outcome: "capped" };
    }
    if (request.checks === 0) await this.clearCapFlag(ticket);
    const start = await this.deps.starts.previewCheckTicket(project.id, ticket.id);
    // AI-881: a check will run on this head, so its proof comes before the merge queue's offer.
    if ((start.started || start.waiting) && !draft) await this.holdAsDraft(repo, report.pr);
    if (start.started) return { outcome: "started", runId: start.started.id };
    if (start.waiting) return { outcome: "held", reason: start.waiting };
    return { outcome: "ignored", reason: start.skipped ?? "not started" };
  }

  /** The agent PR's ticket and the check's target, or why the report starts nothing. */
  private async agentTicket(
    project: Project,
    reporter: string,
    report: PreviewDeployReport,
  ): Promise<
    | { ticket: Ticket; target: NonNullable<ReturnType<typeof previewTargetOf>>; draft: boolean }
    | string
  > {
    const target = previewTargetOf(report);
    if (!target) return "the URL isn't that PR's preview";
    // Tasks run on the project's first repo: a report from another of its repos checks nothing.
    const repo = project.repos[0];
    if (!repo) return "the project has no repo";
    if (repo.toLowerCase() !== reporter.toLowerCase()) return "not the project's build repo";
    const pr = await this.deps.codeHost.getPullRequest(repo, report.pr);
    const refused = previewPrRefusal(pr, report);
    if (refused || !pr) return refused ?? "no such PR";
    const key = ticketKeyFor(project.key, pr);
    const ticket = key ? await this.deps.tracker.getTicketByKey(project.id, key) : null;
    if (!ticket || ticket.archived) return "the PR names no ticket of the project";
    const runs = await this.deps.runs.listForTicket(project.id, ticket.id);
    if (!agentBuiltPr(runs, report.pr)) return "no agent build opened the PR";
    return { ticket, target, draft: pr.draft };
  }

  /**
   * AI-881: turns the agent PR into a draft while its preview check runs, so the merge queue can't
   * take it first (it skips drafts); a passing verdict marks it ready again. A failed call is
   * logged, not thrown: the check still runs.
   */
  private async holdAsDraft(repo: string, pr: number): Promise<void> {
    const set = this.deps.codeHost.setPullRequestDraft;
    if (!set) return;
    try {
      const done = await set.call(this.deps.codeHost, repo, pr, true);
      log("INFO", "agent PR held as draft for its preview check", { pr, done });
    } catch (err) {
      log("WARNING", "agent PR not turned to draft", { pr, error: String(err) });
    }
  }

  /** A newer head gets new checks: the old head's cap flag no longer applies. */
  private async clearCapFlag(ticket: Ticket): Promise<void> {
    const reason = ticket.needsYouReason;
    // A new head gets new checks, so a flag about the old head's check is settled: the cap or a
    // check that couldn't start (`preview_check_cap`), or a check task that failed (AI-1172).
    const stale =
      reason?.kind === "system"
        ? reason.cause === "preview_check_cap"
        : reason?.step === "preview-check";
    if (!stale) return;
    await this.deps.tracker
      .updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: { needsAttention: false, needsYouReason: null } },
        "system",
      )
      .catch((err: unknown) =>
        log("WARNING", "preview cap flag not cleared", { ticket: ticket.key, error: String(err) }),
      );
  }
}
