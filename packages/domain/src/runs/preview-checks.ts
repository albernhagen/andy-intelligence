// Part of the run service: the preview-check task's start (AI-879, ADR-0458).
import {
  PREVIEW_CHECKS_PER_HEAD,
  type PreviewCheckRequest,
  type StoredPreviewVerdict,
  type Project,
  type PreviewCheckTarget,
  type Run,
  type Ticket,
} from "@andy/contracts";
import { DomainError, GitHubLimited, SlotFull } from "../errors";
import { isIntegrateCap } from "../integrate";
import {
  MAX_PREVIEW_CHECKS_PER_TICKET,
  PREVIEW_CHECK_RUN,
  isPreviewCheckOf,
  previewCheckPrompt,
  previewCheckResult,
} from "../preview-checks";
import {
  PREVIEW_RESULTS_HEADING,
  type PreviewResultsInput,
  previewResultsKey,
  renderPreviewResults,
  renderPreviewTable,
  withPreviewTable,
} from "../preview-check-table";
import { flagForAndy, needsYouReasonOf } from "../needs-you-reason";
import { previewGateAction } from "../preview-gate";
import { PROVIDER_BILLING } from "../provider-billing";
import { resolveRoute, skippedText } from "../route-resolver";
import { subscriptionQuotaLevels } from "../route-fallback";
import { countsForDial, log, routeSkips } from "./shared";
import { RunImproveTasks } from "./improve-task";

/** What a preview check's start did: started, waiting on a cap, or skipped and why. */
export type PreviewCheckStart =
  | { started: Run; waiting: null; skipped: null }
  | { started: null; waiting: string; skipped: null }
  | { started: null; waiting: null; skipped: string };

/** `writePreviewTable`'s answer when the PR closed or has a newer head. */
const MOVED_ON = "the PR moved on";

/** Ticket stages a preview check runs in: its PR is open. */
const OPEN_PR_STAGES = new Set(["in_progress", "ready_for_review"]);

export abstract class RunPreviewChecks extends RunImproveTasks {
  /**
   * Starts the preview check the ticket's `previewCheck` asks for (AI-879): one read-only task on
   * the ticket, the `preview-check` step's route (fast tier), `PREVIEW_CHECK_RUN`'s turns and
   * deadline. A cap that blocks it (the project's dial, the global cap, the quota reserve, the
   * spend cap, a pause, GitHub's limit, or the ticket's earlier check still in flight) queues it
   * on the ticket (`queuedStep: "preview-check"`), and every scheduler pass tries it again
   * (`startQueued`), so it starts when a task ends. Skipped, with a log line, when there is no
   * request, the head used its checks, the ticket left review, or builds are off. Never throws.
   */
  async previewCheckTicket(projectId: string, ticketId: string): Promise<PreviewCheckStart> {
    let ticket: Ticket | null = null;
    try {
      ticket = await this.tracker.getTicket(projectId, ticketId);
      const run = await this.startPreviewCheck(projectId, ticket);
      if (ticket?.queuedStep === "preview-check") await this.clearQueued(ticket);
      if (typeof run === "string") {
        log("INFO", "preview check skipped", { projectId, ticketId, why: run });
        if (ticket?.queuedStep === "preview-check") await this.flagSkippedPreviewCheck(ticket, run);
        return { started: null, waiting: null, skipped: run };
      }
      log("INFO", "preview check started", { ticket: ticket?.key, runId: run.id });
      return { started: run, waiting: null, skipped: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (ticket && isIntegrateCap(err)) {
        if (err instanceof GitHubLimited) await this.retryAfterLimit(err.until);
        await this.queuePreviewCheck(ticket, message);
        return { started: null, waiting: message, skipped: null };
      }
      log("WARNING", "preview check not started", { projectId, ticketId, error: message });
      if (ticket?.queuedStep === "preview-check") {
        await this.clearQueued(ticket);
        await this.flagSkippedPreviewCheck(ticket, message);
      }
      return { started: null, waiting: null, skipped: message };
    }
  }

  /** Records the held start on the ticket; a ticket already queued keeps its place in line. */
  private async queuePreviewCheck(ticket: Ticket, why: string): Promise<void> {
    await this.queueStart(
      ticket.projectId,
      ticket.id,
      "preview-check",
      "system",
      `Queued: the preview check waits (${why}); it starts when an agent task ends`,
    ).catch((e: unknown) =>
      log("ERROR", "preview check wait not recorded", { ticket: ticket.key, error: String(e) }),
    );
    log("INFO", "preview check waits", { ticket: ticket.key, error: why });
  }

  /** Why no check runs for this ticket, or the project and repo it runs on. */
  private async previewCheckTarget(
    projectId: string,
    ticket: Ticket | null,
  ): Promise<
    { project: Project; repo: string; ticket: Ticket; request: PreviewCheckRequest } | string
  > {
    const request = ticket?.previewCheck;
    if (!ticket || !request) return "no preview check asked for";
    if (ticket.archived || !OPEN_PR_STAGES.has(ticket.stage)) {
      return `${ticket.key} is no longer in review`;
    }
    if (request.checks >= PREVIEW_CHECKS_PER_HEAD) {
      return `${ticket.key}'s head had ${PREVIEW_CHECKS_PER_HEAD} preview checks`;
    }
    if (!this.executor) return "nowhere to run it: connect GitHub first";
    const earlier = (await this.runs.listForTicket(projectId, ticket.id)).filter(
      (r) => r.step === "preview-check" && r.executor !== null,
    );
    if (earlier.length >= MAX_PREVIEW_CHECKS_PER_TICKET) {
      return `${ticket.key} had ${MAX_PREVIEW_CHECKS_PER_TICKET} preview checks, the most one ticket gets`;
    }
    const project = await this.tracker.getProject(projectId);
    if (!project) return `project ${projectId} not found`;
    if (!project.buildEnabled) return `builds are off for project ${project.key}`;
    const repo = project.repos[0];
    if (!repo) return `project ${project.key} has no repo`;
    return { project, repo, ticket, request };
  }

  /** Throws the cap that holds the start (queued by the caller), or returns. */
  private async checkPreviewCaps(project: Project, ticket: Ticket): Promise<number> {
    if (project.paused) throw new DomainError("paused", `auto-build is paused for ${project.key}`);
    const everywhere = await this.inFlightEverywhere();
    const cap = await this.globalCapFor(project.id);
    const active = everywhere.filter((r) => r.projectId === project.id);
    if (active.some((r) => isPreviewCheckOf(r, ticket.id))) {
      throw new DomainError("run_limit", `a preview check for ${ticket.key} is in flight`);
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new SlotFull(`project ${project.key} is at its agent-tasks-at-once dial`);
    }
    if (everywhere.length >= cap) {
      throw new SlotFull("the cap on agent tasks across all projects is reached");
    }
    this.checkGitHubLimit();
    return cap;
  }

  /** Starts the preview-check task, or returns why it doesn't run (no throw for those). */
  private async startPreviewCheck(projectId: string, found: Ticket | null): Promise<Run | string> {
    const target = await this.previewCheckTarget(projectId, found);
    if (typeof target === "string") return target;
    const { project, repo, ticket, request } = target;
    const cap = await this.checkPreviewCaps(project, ticket);
    const resolved = resolveRoute("preview-check", "fast", await this.routingOf(projectId));
    const route = resolved.route;
    if (route?.harness !== "claude-code") {
      const why = route
        ? `its route is ${route.harness}; the preview check runs only on claude-code`
        : skippedText(resolved.skipped);
      return `no usable preview-check route in the ${resolved.tier} tier: ${why}`;
    }
    if (PROVIDER_BILLING[route.provider] === "subscription") {
      const routing = await this.routingOf(projectId);
      const levels = await subscriptionQuotaLevels(this.quota, routing, this.now());
      if (levels[route.provider] === "pause") {
        throw new DomainError("quota_reserve", `${route.provider} is at its quota reserve`);
      }
    }
    const previewCheck = {
      url: request.url,
      service: request.service,
      pr: request.pr,
      gitSha: request.gitSha,
    };
    const run = await this.runs.create({
      projectId,
      ticketId: ticket.id,
      step: "preview-check",
      route,
      routeSkips: routeSkips(resolved),
      tier: resolved.tier,
      deadline: new Date(
        this.now().getTime() + PREVIEW_CHECK_RUN.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt: previewCheckPrompt(project, ticket, previewCheck),
      maxTurns: PREVIEW_CHECK_RUN.maxTurns,
      previewCheck,
    });
    await this.claimSlot(run, project, ticket, cap);
    const budget = await this.reserveSpend(run);
    let started: Run;
    try {
      started = await this.dispatchRun(
        run,
        ticket,
        repo,
        `Started a preview check of PR #${request.pr} at ${request.gitSha.slice(0, 12)} (${route.model})`,
        budget,
      );
    } catch (err) {
      await this.closeSpend(run);
      if (!isIntegrateCap(err)) await this.flagDispatchFailed(run, ticket, request, err);
      throw err;
    }
    await this.countPreviewCheck(ticket, request.gitSha);
    return started;
  }

  /**
   * AI-1172: a check whose dispatch to the executor failed never runs, so its draft PR would wait
   * for the next push. Flags the ticket with the failed task's reason (as a check that ran and
   * failed does), when `previewCheckStillWaits` says the PR waits on it. Never throws.
   */
  private async flagDispatchFailed(
    run: Run,
    ticket: Ticket,
    request: PreviewCheckRequest,
    err: unknown,
  ): Promise<void> {
    const message = err instanceof Error ? err.message : String(err);
    try {
      if (!(await this.previewCheckStillWaits(ticket, request))) return;
      const failed = (await this.runs.get(run.id)) ?? run;
      const stored = needsYouReasonOf(failed, "task_failed", failed.error ?? message, this.now());
      const why = `The preview-check task never ran: ${message} (${run.id}). PR #${request.pr} stays draft until a preview check passes: re-run the PR's preview deploy or push again`;
      await this.flagNeedsYou(failed, why, stored);
    } catch (e) {
      log("ERROR", "preview check dispatch failure not flagged", {
        ticket: ticket.key,
        error: String(e),
      });
    }
  }

  /**
   * AI-1172: a queued check that a later scheduler pass skipped (or couldn't start) leaves the
   * queue, so its draft PR would wait for the next push. Flags the ticket `preview_check_cap` (its
   * action opens the PR, where a re-run or a push gets new checks) with why, as Andy chose: no new
   * Needs-you reason. Only when `previewCheckStillWaits` says the PR waits on it. Never throws.
   */
  private async flagSkippedPreviewCheck(ticket: Ticket, why: string): Promise<void> {
    const request = ticket.previewCheck;
    if (!request) return;
    try {
      if (!(await this.previewCheckStillWaits(ticket, request))) return;
      await flagForAndy(
        this.tracker,
        ticket,
        "preview_check_cap",
        `The queued preview check couldn't start: ${why}. PR #${request.pr} stays draft until a preview check passes: fix what it names, then re-run the PR's preview deploy or push again.`,
        this.now(),
      );
      log("WARNING", "skipped preview check flagged", { ticket: ticket.key, why });
    } catch (e) {
      log("ERROR", "skipped preview check not flagged", { ticket: ticket.key, error: String(e) });
    }
  }

  /**
   * Whether a check that didn't start leaves its PR waiting: the ticket isn't flagged already,
   * still asks for this head (a newer push has its own check), and its PR is open, draft and at
   * that head (a ready or closed PR, or a newer head, waits on nothing). Read fresh.
   */
  private async previewCheckStillWaits(
    ticket: Ticket,
    request: PreviewCheckRequest,
  ): Promise<boolean> {
    const fresh = await this.tracker.getTicket(ticket.projectId, ticket.id);
    if (!fresh || fresh.needsAttention || fresh.previewCheck?.gitSha !== request.gitSha) {
      return false;
    }
    const host = this.codeHost;
    if (!host?.getPullRequest) return false;
    const repo = (await this.tracker.getProject(ticket.projectId))?.repos[0];
    if (!repo) return false;
    const pr = await host.getPullRequest(repo, request.pr);
    return pr?.state === "open" && pr.draft && pr.headSha === request.gitSha;
  }

  /**
   * Counts a started check against its head (the per-head cap counts checks that reached the
   * executor, never a start a cap refused). Read fresh: a newer head reported meanwhile keeps its
   * own request and count. Logs, never throws: the task runs either way.
   */
  private async countPreviewCheck(ticket: Ticket, gitSha: string): Promise<void> {
    try {
      const fresh = await this.tracker.getTicket(ticket.projectId, ticket.id);
      const current = fresh?.previewCheck;
      if (current?.gitSha !== gitSha) return;
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: { previewCheck: { ...current, checks: current.checks + 1 } } },
        "system",
      );
    } catch (err) {
      log("ERROR", "preview check not counted", { ticket: ticket.key, error: String(err) });
    }
  }

  /** The oldest run wins a race for the last slot (ADR-0079); a loser fails and waits. */
  private async claimSlot(run: Run, project: Project, ticket: Ticket, cap: number): Promise<void> {
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === project.id);
    const won =
      after.slice(0, cap).some((r) => r.id === run.id) &&
      inProject
        .filter(countsForDial)
        .slice(0, project.runsAtOnce)
        .some((r) => r.id === run.id) &&
      inProject.find((r) => isPreviewCheckOf(r, ticket.id))?.id === run.id;
    if (!won) {
      await this.fail(run.id, "another agent task started at the same time");
      throw new SlotFull(`project ${project.key} has no free agent task slot`);
    }
  }

  /**
   * A preview-check task's result (AI-879), checked against its ticket (`previewCheckVerdictFor`):
   * the verdict to keep on the run, or why it was rejected (the run then fails).
   */
  protected async previewVerdictOf(
    run: Run,
    output: unknown,
  ): Promise<{ verdict: StoredPreviewVerdict; summary: string } | { error: string }> {
    const ticket = run.ticketId ? await this.tracker.getTicket(run.projectId, run.ticketId) : null;
    if (!ticket) return { error: "the preview check's ticket is gone" };
    return previewCheckResult(output, ticket.key);
  }

  /**
   * Shows an accepted verdict (AI-880): the PR's preview-check table and one model-written ticket
   * comment, both only while the PR is still at the checked head (an older head's late verdict
   * never replaces a newer one's), and the comment only when a criterion's result differs from
   * the last results posted on the ticket. Never throws: the verdict is already kept on the run.
   */
  protected async showPreviewVerdict(run: Run, verdict: StoredPreviewVerdict): Promise<void> {
    const target = run.previewCheck;
    if (!target || !run.ticketId) return;
    const input: PreviewResultsInput = {
      verdict,
      gitSha: target.gitSha,
      logUrl: run.links.executorRun ?? null,
      pr: target.pr,
    };
    try {
      const written = await this.writePreviewTable(run.projectId, target, input);
      log("INFO", "preview table", { runId: run.id, pr: target.pr, written });
      if (written === MOVED_ON) return;
      await this.readyIfPassed(run.projectId, target, verdict);
      const last = await this.lastPostedVerdict(run.projectId, run.ticketId);
      if (last && previewResultsKey(last) === previewResultsKey(verdict)) return;
      const body = renderPreviewResults(input);
      await this.tracker.addComment(run.projectId, run.ticketId, body, `agent:${run.id}`);
    } catch (err) {
      log("WARNING", "preview results not shown", { runId: run.id, error: String(err) });
    }
  }

  /**
   * AI-881: a passing verdict (no criterion failed) marks the draft PR ready for review, only
   * while the PR is open at the checked head. A failed one leaves it draft: the fix dispatcher
   * reads the verdict from the run (`previewFailureOn`) and queues a fix under the shared cap.
   */
  private async readyIfPassed(
    projectId: string,
    target: PreviewCheckTarget,
    verdict: StoredPreviewVerdict,
  ): Promise<void> {
    const host = this.codeHost;
    if (previewGateAction(verdict) !== "ready" || !host?.getPullRequest) return;
    if (!host.setPullRequestDraft) return;
    const repo = (await this.tracker.getProject(projectId))?.repos[0];
    if (!repo) return;
    const pr = await host.getPullRequest(repo, target.pr);
    if (pr?.state !== "open" || !pr.draft || pr.headSha !== target.gitSha) return;
    const done = await host.setPullRequestDraft(repo, target.pr, false);
    log("INFO", "preview check passed: PR ready for review", { pr: target.pr, done });
  }

  /** The verdict of the ticket's newest preview-results comment, or null. */
  private async lastPostedVerdict(
    projectId: string,
    ticketId: string,
  ): Promise<StoredPreviewVerdict | null> {
    const events = await this.tracker.listEvents(projectId, ticketId);
    const posted = events.findLast(
      (e) => e.kind === "comment" && e.body?.startsWith(PREVIEW_RESULTS_HEADING) === true,
    );
    const runId = posted?.actor.startsWith("agent:") ? posted.actor.slice(6) : null;
    return runId ? ((await this.runs.get(runId))?.previewVerdict ?? null) : null;
  }

  /** Writes the table into the PR's description; what happened, for the log. */
  private async writePreviewTable(
    projectId: string,
    target: PreviewCheckTarget,
    input: PreviewResultsInput,
  ): Promise<string> {
    const host = this.codeHost;
    if (!host?.getPullRequest || !host.editPullRequestBody) return "no code host";
    const repo = (await this.tracker.getProject(projectId))?.repos[0];
    if (!repo) return "no repo";
    const pr = await host.getPullRequest(repo, target.pr);
    if (pr?.state !== "open" || pr.headSha !== target.gitSha) return MOVED_ON;
    const table = renderPreviewTable(input);
    return host.editPullRequestBody(repo, target.pr, (body) => withPreviewTable(body, table));
  }
}
