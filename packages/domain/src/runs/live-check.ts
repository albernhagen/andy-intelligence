// Starting a live check task and applying its result (AI-1468, ADR-0733).
import { notFound, type Project, type Run, type Ticket } from "@andy/contracts";
import { countsTowardBuildLimit } from "../dispatch-caps";
import { BuildLimit, DomainError, GitHubUnanswered, SlotFull } from "../errors";
import {
  GITHUB_WAIT_NOTE,
  LIVE_CHECK_RUN,
  LiveCheckUnanswered,
  MAX_LIVE_CHECK_RUNS_PER_TICKET,
  capEvidence,
  criteriaProblem,
  gitHubWait,
  gitHubWaitState,
  isLiveCheck,
  liveCheckPrompt,
  type LiveCheckFound,
  type LiveCheckReader,
} from "../live-check";
import { applyLiveCheck, sendBackUnanswered, type LiveCheckTickets } from "../live-check-verdict";
import { countsForDial, log, routeSkips, skippedNote, tryOf, type RouteFallback } from "./shared";
import { RunStarts } from "./start";

/** Live check tasks: a Ready ticket marked as one runs read-only instead of building. */
export abstract class RunLiveChecks extends RunStarts {
  protected liveChecks: { reader: LiveCheckReader; tickets: LiveCheckTickets } | null = null;

  /** Wired after construction: the ticket service is built after this one. Null: they can't start. */
  setLiveChecks(deps: RunLiveChecks["liveChecks"]): void {
    this.liveChecks = deps;
  }

  /** What a live check ticket starts is its read-only task, never a build; its retry too. */
  override async start(...args: Parameters<RunStarts["start"]>): Promise<Run> {
    const [projectId, ticketId, step, retryOf, opts = {}] = args;
    if (step !== "build") return super.start(...args);
    const ticket = await this.requireTicket(projectId, ticketId);
    if (!isLiveCheck(ticket) && retryOf?.step !== "live-check") return super.start(...args);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    return this.startLiveCheck(project, ticket, retryOf, opts);
  }

  /**
   * One read-only task on a live check ticket: the control plane reads the evidence and puts it
   * in the prompt. The build's rules for who and when apply (worker, stage, Ready checklist,
   * blockers), then the dial, caps, quota and spend; builds may be off, as for refine. With
   * nothing to read there is no task: the ticket goes to Ideas saying what is missing
   * (`LiveCheckUnanswered`). While GitHub can't answer, the start waits (`GitHubLimited`).
   */
  private async startLiveCheck(
    project: Project,
    ticket: Ticket,
    retryOf: Run | undefined,
    opts: { fallback?: RouteFallback | undefined; byOwner?: boolean },
  ): Promise<Run> {
    const reader = this.liveChecks?.reader;
    if (!reader) {
      throw new DomainError("executor_unavailable", "live checks need GitHub connected");
    }
    if (!isLiveCheck(ticket)) {
      throw new DomainError("not_buildable", `${ticket.key} isn't a live check any more`);
    }
    const repo = project.repos[0];
    if (!repo) throw new DomainError("invalid_repo", `project ${project.key} has no repo`);
    const effective = await this.withEpic(ticket);
    await this.checkBuildable(effective, project, false);
    if (!opts.byOwner) await this.checkLiveCheckCap(ticket);
    const cap = await this.globalCapFor(project.id);
    await this.checkSlot(project, ticket, cap);
    this.checkGitHubLimit();
    // Before the reads: a start with no route or no quota reads nothing.
    const resolved = await this.routeFor(effective, "live-check", {
      quiet: !!retryOf,
      fallback: opts.fallback,
    });
    const prompt = await this.liveCheckPromptFor(reader, ticket, project, repo);
    const run = await this.runs.create({
      projectId: project.id,
      ticketId: ticket.id,
      step: "live-check",
      route: resolved.route,
      routeSkips: routeSkips(resolved),
      tier: resolved.tier,
      deadline: new Date(
        this.now().getTime() + LIVE_CHECK_RUN.timeoutMinutes * 60_000,
      ).toISOString(),
      prompt,
      maxTurns: LIVE_CHECK_RUN.maxTurns,
      ...tryOf(retryOf),
    });
    if (!(await this.wonSlot(run, project, cap))) {
      await this.dropDuplicate(run.id);
      throw new SlotFull(`project ${project.key} has no free agent task slot`);
    }
    const budget = await this.reserveSpend(run);
    let dispatched: Run;
    try {
      const started = `Started a live check (${run.route.model})${skippedNote(resolved)}`;
      dispatched = await this.dispatchRun(run, ticket, repo, started, budget);
    } catch (err) {
      await this.closeSpend(run);
      throw err;
    }
    await this.markInProgress(ticket);
    return dispatched;
  }

  /** The task's prompt with its evidence; with nothing to judge, the ticket goes back instead. */
  private async liveCheckPromptFor(
    reader: LiveCheckReader,
    ticket: Ticket,
    project: Project,
    repo: string,
  ): Promise<string> {
    let missing = criteriaProblem(ticket);
    if (!missing) {
      const evidence = capEvidence(await this.readEvidence(reader, ticket, project, repo));
      // The limit may have run out under the reads: wait, don't judge without what they missed.
      this.checkGitHubLimit();
      if (evidence.items.length > 0) return liveCheckPrompt(ticket, repo, evidence);
      missing = evidence.gaps.map((g) => g.text).join("; ") || "nothing it lists could be read";
    }
    await sendBackUnanswered(this.tracker, ticket, missing);
    await this.tracker.addComment(
      ticket.projectId,
      ticket.id,
      `Live check: not enough evidence, so no task ran and the ticket is back in Ideas. Missing: ${missing}.`,
      "system",
    );
    log("INFO", "live check has nothing to read", { ticket: ticket.key });
    throw new LiveCheckUnanswered(ticket.key, missing);
  }

  /**
   * The evidence. While GitHub can't answer, throws the wait; once its reads kept
   * failing for `MAX_GITHUB_WAIT_MS`, that is the gap, so the ticket goes back instead of waiting forever.
   */
  private async readEvidence(
    reader: LiveCheckReader,
    ticket: Ticket,
    project: Project,
    repo: string,
  ): Promise<LiveCheckFound> {
    try {
      return await reader.read(ticket, project, repo);
    } catch (err) {
      const wait = gitHubWait(err, this.now());
      if (!(wait instanceof GitHubUnanswered)) throw wait ?? err;
      if (!(await this.waitedTooLong(ticket))) throw wait;
      const text = "GitHub kept failing for 6 hours on something this ticket lists";
      return { items: [], gaps: [{ text }] };
    }
  }

  /** Notes on the ticket that its start waits for GitHub; true when reads failed for too long. */
  private async waitedTooLong(ticket: Ticket): Promise<boolean> {
    const [events, runs] = await Promise.all([
      this.tracker.listEvents(ticket.projectId, ticket.id),
      this.runs.listForTicket(ticket.projectId, ticket.id),
    ]);
    // A wait ends when a task started or the ticket moved: an older note isn't this one's.
    const from = [
      ...runs.flatMap((r) => r.createdAt ?? []),
      ...events.filter((e) => e.kind === "stage_changed").map((e) => e.createdAt),
    ].reduce((a, b) => (a > b ? a : b), "");
    const notedAt = events
      .filter((e) => e.actor === "system" && e.body === GITHUB_WAIT_NOTE && e.createdAt >= from)
      .map((e) => e.createdAt);
    const { tooLong, note } = gitHubWaitState(notedAt, this.now());
    if (note)
      await this.tracker.addComment(ticket.projectId, ticket.id, GITHUB_WAIT_NOTE, "system");
    return tooLong;
  }

  private async checkLiveCheckCap(ticket: Ticket): Promise<void> {
    const ran = (await this.runs.listForTicket(ticket.projectId, ticket.id)).filter(
      (r) => r.step === "live-check" && countsTowardBuildLimit(r),
    );
    if (ran.length < MAX_LIVE_CHECK_RUNS_PER_TICKET) return;
    throw new BuildLimit(`${ticket.key} has had ${ran.length} live check tasks`, [
      `limit: ${MAX_LIVE_CHECK_RUNS_PER_TICKET} per ticket`,
    ]);
  }

  /** Refuses the start while the ticket has a task in flight or no slot is free (ADR-0079). */
  private async checkSlot(project: Project, ticket: Ticket, cap: number): Promise<void> {
    const everywhere = await this.inFlightEverywhere();
    const active = everywhere.filter((r) => r.projectId === project.id);
    if (active.some((r) => r.ticketId === ticket.id)) {
      throw new DomainError("run_limit", `${ticket.key} already has an agent task in flight`);
    }
    if (active.filter(countsForDial).length >= project.runsAtOnce) {
      throw new SlotFull(`project ${project.key} is at its agent-tasks-at-once dial`);
    }
    if (everywhere.length >= cap) {
      throw new SlotFull("the cap on agent tasks across all projects is reached");
    }
  }

  /** Whether the created run is inside every cap and the ticket's oldest: the older start wins. */
  private async wonSlot(run: Run, project: Project, cap: number): Promise<boolean> {
    const after = await this.inFlightEverywhere();
    const inProject = after.filter((r) => r.projectId === project.id);
    const has = (runs: readonly Run[]) => runs.some((r) => r.id === run.id);
    return (
      has(after.slice(0, cap)) &&
      has(inProject.filter(countsForDial).slice(0, project.runsAtOnce)) &&
      inProject.find((r) => r.ticketId === run.ticketId)?.id === run.id
    );
  }

  /** A finished live check's result, applied to its ticket; `error` fails the run. Never throws. */
  protected async applyLiveCheckResult(
    run: Run,
    output: unknown,
  ): Promise<{ summary: string | null; error: string | null }> {
    const failed = (error: string) => {
      log("WARNING", "live check result rejected", { runId: run.id, error });
      return { summary: null, error };
    };
    if (!this.liveChecks) return failed("live checks aren't wired on this instance");
    try {
      const applied = await applyLiveCheck(
        this.tracker,
        this.liveChecks.tickets,
        run,
        output,
        this.now(),
      );
      return "error" in applied ? failed(applied.error) : { summary: applied.summary, error: null };
    } catch (err) {
      return failed(`couldn't record the live check on the ticket: ${String(err).slice(0, 300)}`);
    }
  }
}
