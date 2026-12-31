// Part of the run service (AI-727: split from runs.ts).
import {
  RUN_PROMPT_MAX,
  type Project,
  type Question,
  type Run,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { countsTowardBuildLimit, wasDispatched } from "../dispatch-caps";
import { isDispatchable, resolveWorker } from "../worker";
import {
  BUILDABLE_STAGES,
  MAX_BUILD_RUNS_PER_TICKET,
  buildPrompt,
  previousAttempt,
  unfinishedBlockers,
} from "../builds";
import { checkDorToBuild } from "../dor";
import { BRIEF_PATH } from "../brief-render";
import { settledFromQuestions } from "../settled-answers";
import { briefContext } from "../brief-context";
import { BuildLimit, DomainError } from "../errors";
import { ticketByRef } from "../ticket-reads";
import { verifyFindings } from "../verify-history";
import { WORKFLOWS_NOT_ACCEPTED } from "../failure-cause";
import { clearMergeHold } from "../merge-hold-flags";
import type { SyncTarget } from "../sync-runs";
import {
  type StartableStep,
  MAX_REFINE_RUNS_PER_TICKET,
  log,
  TASK_REPLACED_CAUSES,
} from "./shared";
import { refinePrompt } from "./refine-prompt";
import { freshBuildContext } from "../fresh-build-marks";
import {
  deployFailureContext,
  failedDeployRun,
  type FailedDeployContext,
  type FailedDeployRun,
} from "../deploy-failure-context";
import { RunDispatch } from "./dispatch";

/**
 * Whether a ticket may start a step, the step's prompt, and the ticket moves a start makes.
 */
export abstract class RunTicketChecks extends RunDispatch {
  /** The step's latest task on the ticket when it failed; undefined otherwise or unreadable. */
  protected async lastFailed(
    projectId: string,
    ticketId: string,
    step: StartableStep,
  ): Promise<Run | undefined> {
    try {
      // Newest first, as the store lists them.
      const latest = (await this.runs.listForTicket(projectId, ticketId)).find(
        (r) => r.step === step,
      );
      return latest?.status === "failed" ? latest : undefined;
    } catch (err) {
      // Optional context: the task still starts without it.
      log("WARNING", "previous attempt unreadable", { ticketId, error: String(err) });
      return undefined;
    }
  }

  protected async promptFor(
    step: StartableStep,
    ticket: Ticket,
    repo: string,
    questions: Question[],
    reservedAdr: number | null,
    checks: readonly string[],
    /** AI-673: the failed attempt this start follows, if any. */
    previousRun?: Run,
  ): Promise<string> {
    const prompt = await this.basePrompt(
      step,
      ticket,
      repo,
      questions,
      reservedAdr,
      checks,
      previousRun,
    );
    const brief = briefContext(await this.readBrief(ticket.projectId, repo), step);
    if (brief.length === 0) return prompt;
    const withBrief = [prompt, ...brief].join("\n");
    if (withBrief.length <= RUN_PROMPT_MAX) return withBrief;
    // The brief is optional context: it must never make a run's prompt too long to store.
    log("WARNING", "project brief left out: the prompt would pass its cap", {
      ticket: ticket.key,
      promptChars: prompt.length,
      max: RUN_PROMPT_MAX,
    });
    return prompt;
  }

  /**
   * AI-458: the failed verdict a build after a failed verification should fix, if any; AI-866:
   * the fresh-build note after a PR's fix tasks ran out, if any; AI-867: the failed deploy run
   * after a `deploy_failed` flag, if any. One timeline read.
   */
  protected async findingsFor(ticket: Ticket): Promise<{
    verify: string | null;
    fresh: string | null;
    deploy: FailedDeployRun | null;
  }> {
    try {
      const events = await this.tracker.listEvents(ticket.projectId, ticket.id);
      return {
        verify: verifyFindings(events),
        fresh: freshBuildContext(events),
        deploy: failedDeployRun(events),
      };
    } catch (err) {
      // Optional context: a build still starts without it.
      log("WARNING", "verify findings unreadable", { ticket: ticket.key, error: String(err) });
      return { verify: null, fresh: null, deploy: null };
    }
  }

  /**
   * AI-867: the failed deploy run's jobs and log end, read from the code host of the build's own
   * repo. Null when there is no such run, it is another repo's, or the host can't be read.
   */
  protected async deployContextFor(
    ticket: Ticket,
    repo: string,
    run: FailedDeployRun | null,
  ): Promise<FailedDeployContext | null> {
    const host = this.codeHost;
    if (!run || !host?.listHeadChecks || !host.checkLog) return null;
    if (run.repo.toLowerCase() !== repo.toLowerCase()) return null;
    try {
      return await deployFailureContext(
        { listHeadChecks: host.listHeadChecks.bind(host), checkLog: host.checkLog.bind(host) },
        run,
      );
    } catch (err) {
      // Optional context: the fix build still starts without it.
      log("WARNING", "failed deploy unreadable", { ticket: ticket.key, error: String(err) });
      return null;
    }
  }

  protected async basePrompt(
    step: StartableStep,
    ticket: Ticket,
    repo: string,
    questions: Question[],
    reservedAdr: number | null,
    checks: readonly string[],
    previousRun?: Run,
  ): Promise<string> {
    if (step === "build") {
      const findings = await this.findingsFor(ticket);
      return buildPrompt(
        ticket,
        repo,
        questions,
        reservedAdr,
        findings.verify,
        previousAttempt(previousRun),
        checks,
        findings.fresh,
        await this.deployContextFor(ticket, repo, findings.deploy),
      );
    }
    // AI-559: the epic's settled decisions apply to its children; refine must not re-ask them.
    const epicAnswers = ticket.parentId
      ? settledFromQuestions(
          await this.tracker.listQuestions({ ticketId: ticket.parentId, status: "answered" }),
        )
      : [];
    const prompt = refinePrompt(ticket, repo, questions, epicAnswers, previousAttempt(previousRun));
    // AI-1401: after the ticket data, so the fixed prefix still caches (ADR-0046).
    return [prompt, ...(await this.sharedFilesBlock(ticket.projectId))].join("\n");
  }

  /**
   * The project brief from the repo's default branch (AI-112, ADR-0053), read through the code
   * host at dispatch, never by the agent. Missing, or unreadable: null, and the task starts.
   */
  protected async readBrief(projectId: string, repo: string): Promise<string | null> {
    return this.readRepoDoc(projectId, repo, BRIEF_PATH, "project brief");
  }

  /**
   * Builds run on a Ready or In progress ticket that meets the Ready checklist, whose
   * blockers are Done, at most MAX_BUILD_RUNS_PER_TICKET times unless `capped` is false (Andy's start).
   */
  protected async checkBuildable(ticket: Ticket, project: Project, capped = true): Promise<void> {
    if (!isDispatchable(ticket, project)) {
      const worker = resolveWorker(ticket, project);
      const held = worker === "me" || worker === "session";
      const who =
        worker === "me"
          ? "is assigned to Andy"
          : worker === "session"
            ? "is held by a session"
            : "has no worker yet";
      throw new DomainError("not_buildable", `${ticket.key} ${who}`, [
        held ? "switch its worker to agent to let an agent build" : "pick a worker first",
      ]);
    }
    if (ticket.type === "epic") {
      throw new DomainError("not_buildable", `${ticket.key} is an epic`, [
        "epics never run (ADR-0058); build its child tickets",
      ]);
    }
    if (!BUILDABLE_STAGES.includes(ticket.stage)) {
      throw new DomainError("not_buildable", `${ticket.key} is in ${ticket.stage}`, [
        "build runs on Ready or In progress tickets",
      ]);
    }
    const open = await this.tracker.listQuestions({ ticketId: ticket.id, status: "open" });
    const dor = checkDorToBuild(ticket, open.length);
    if (!dor.met) {
      throw new DomainError(
        "not_buildable",
        `${ticket.key} doesn't meet the Ready checklist`,
        dor.missing,
      );
    }
    const blockers = unfinishedBlockers(ticket, await this.blockerStages(ticket));
    if (blockers.length > 0) {
      throw new DomainError("not_buildable", `${ticket.key} is blocked by ${blockers.join(", ")}`, [
        "blockers must be Done first",
      ]);
    }
    if (!capped) return;
    const builds = (await this.runs.listForTicket(ticket.projectId, ticket.id)).filter(
      (r) => r.step === "build" && countsTowardBuildLimit(r),
    );
    if (builds.length >= MAX_BUILD_RUNS_PER_TICKET) {
      throw new BuildLimit(`${ticket.key} has had ${builds.length} build tasks`, [
        `limit: ${MAX_BUILD_RUNS_PER_TICKET} per ticket; finish it by hand`,
      ]);
    }
  }

  /**
   * AI-1245: a build a person asks for is refused while the ticket's PR is open (a second build
   * would start without asking). Rework, restart and fresh builds call `start`, not this.
   */
  protected async checkNoOpenPr(projectId: string, ticketId: string): Promise<void> {
    const pr = await this.tracker.getLatestPullRequest(projectId, ticketId);
    if (pr?.state !== "open") return;
    throw new DomainError("not_buildable", `PR #${pr.number} is open`, [
      'merge or close the PR first, or use "Close the PR and build fresh"',
    ]);
  }

  /** Stage of each ticket a `blockedBy` entry can name, by key and by id (see unfinishedBlockers). */
  async blockerStages(ticket: Ticket): Promise<Map<string, Stage>> {
    const stages = new Map<string, Stage>();
    // One read per blocker, not one list per project (AI-222); a failed read leaves it unknown.
    await Promise.all(
      ticket.blockedBy.map(async (ref) => {
        const t = await ticketByRef(this.tracker, ticket.projectId, ref).catch(() => null);
        if (!t) return;
        stages.set(ref, t.stage);
        stages.set(t.key, t.stage);
        stages.set(t.id, t.stage);
      }),
    );
    return stages;
  }

  /**
   * Ready → In progress as `system` once a build is dispatched (ADR-0063), clearing Needs-you (a
   * restart after a flag). A ticket already In progress (a retry) only loses the flag. Logs on
   * conflict: the run is dispatched either way.
   */
  protected async markInProgress(ticket: Ticket): Promise<void> {
    try {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        {
          fields: {
            needsAttention: false,
            // AI-899: the queued start, if any, is this one.
            ...(ticket.queuedStep ? { queuedStep: null, queuedAt: null } : {}),
          },
          ...(ticket.stage === "ready"
            ? { stage: { to: "in_progress" as const, forced: false, reason: null } }
            : {}),
          ifUpdatedAt: ticket.updatedAt,
        },
        "system",
      );
    } catch (err) {
      log("ERROR", "ticket not moved to in progress at build dispatch", {
        ticket: ticket.key,
        error: String(err),
      });
    }
  }

  /** Drops a ticket's queued start (AI-899): it started, or can't. */
  protected async clearQueued(ticket: Ticket): Promise<void> {
    await this.tracker
      .updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: { queuedStep: null, queuedAt: null } },
        "system",
      )
      .catch((err: unknown) =>
        log("ERROR", "queued start not cleared", { ticket: ticket.key, error: String(err) }),
      );
  }
  /**
   * A new refine or plan task was dispatched: the older flag no longer says why the ticket waits
   * (ADR-0177), and the task now works on it. AI-719: the flag goes with its reason (dropping only
   * the reason left MEDI-15 in Needs-you with none); the task flags it again if it needs Andy.
   * Only flags the new task replaces: a failed task, or a refine, plan or start step's own system
   * cause. Any other flag (a `todo` hand step, a person's flag, open questions, Verifying) keeps its
   * reason and stays. Logs, never throws: the run is dispatched either way.
   */
  protected async clearStaleFlag(ticket: Ticket): Promise<void> {
    const r = ticket.needsYouReason;
    if (!r) return;
    if (r.kind === "system" && !TASK_REPLACED_CAUSES.has(r.cause)) return;
    try {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        { fields: { needsAttention: false, needsYouReason: null } },
        "system",
      );
    } catch (err) {
      log("ERROR", "stale Needs-you reason not cleared", {
        ticket: ticket.key,
        error: String(err),
      });
    }
  }

  /** AI-1496: a new update from main replaces a refused one's flag; refused again, it flags again. */
  protected async clearRefusedSyncFlag(ticket: Ticket): Promise<void> {
    const r = ticket.needsYouReason;
    if (r?.kind !== "task_failed" || r.step !== "sync") return;
    if (WORKFLOWS_NOT_ACCEPTED.test(r.failure?.evidence ?? "")) await this.clearStaleFlag(ticket);
  }

  /**
   * AI-891: a PR an update from main is working on isn't ready for Andy's merge, so its
   * `merge_hold` flag leaves Needs-you; the gate flags it again once the new head is clean. Never
   * fails the start: a flag left behind clears on the gate's next read of the pushed head.
   */
  protected async clearHoldWhileSyncing(projectId: string, ticketId: string, target: SyncTarget) {
    try {
      const fresh = await this.tracker.getTicket(projectId, ticketId);
      if (!fresh) return;
      await this.clearRefusedSyncFlag(fresh);
      const cleared = await clearMergeHold(
        this.tracker,
        fresh,
        target.number,
        "it conflicts with main, and an update from main is merging main into it",
        this.now(),
      );
      // The build task forgets its flag too, so the gate flags the clean synced head again.
      if (cleared && target.buildRunId) {
        await this.runs.update(target.buildRunId, { gateFlaggedAt: null }, ["succeeded"]);
      }
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "merge hold not cleared at sync start",
          component: "runs",
          ticketId,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  }

  /**
   * Refine runs on an Up-next ticket (an epic too, AI-115), with no open questions (answer them first: the next pass
   * sees the answers), at most MAX_REFINE_RUNS_PER_TICKET times.
   */
  protected async checkRefinable(ticket: Ticket, capped = true): Promise<void> {
    if (ticket.stage !== "backlog") {
      throw new DomainError("not_refinable", `${ticket.key} is in ${ticket.stage}`, [
        "refine runs on Up next tickets; move it back to Backlog, then into Up next, to re-refine",
      ]);
    }
    if (ticket.archived) {
      throw new DomainError("not_refinable", `${ticket.key} is archived`);
    }
    if (ticket.upNextRank === null) {
      throw new DomainError("not_refinable", `${ticket.key} is in Ideas`, [
        "refine runs on entry to Up next (ADR-0075); move it there",
      ]);
    }
    const open = await this.tracker.listQuestions({ ticketId: ticket.id, status: "open" });
    if (open.length > 0) {
      throw new DomainError("not_refinable", `${ticket.key} has ${open.length} open question(s)`, [
        "answer them first, so the next refine pass sees the answers",
      ]);
    }
    if (!capped) return;
    const refines = (await this.runs.listForTicket(ticket.projectId, ticket.id)).filter(
      (r) => r.step === "refine" && wasDispatched(r),
    );
    if (refines.length >= MAX_REFINE_RUNS_PER_TICKET) {
      throw new DomainError("run_limit", `${ticket.key} has had ${refines.length} refine tasks`, [
        `limit: ${MAX_REFINE_RUNS_PER_TICKET} per ticket; refine it by hand or ask Andy to raise it`,
      ]);
    }
  }
}
