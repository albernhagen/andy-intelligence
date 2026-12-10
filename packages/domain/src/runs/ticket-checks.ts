// Part of the run service (AI-727: split from runs.ts).
import {
  RUN_PROMPT_MAX,
  type PlanApproval,
  type Project,
  type Question,
  type Run,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { wasDispatched } from "../dispatch-caps";
import { isDispatchable, resolveWorker } from "../worker";
import {
  BUILDABLE_STAGES,
  MAX_BUILD_RUNS_PER_TICKET,
  buildPrompt,
  previousAttempt,
  ticketSnapshot,
  unfinishedBlockers,
} from "../builds";
import { MAX_PLAN_RUNS_PER_TICKET, planPrompt, planState, type PlanState } from "../plans";
import { checkDor } from "../dor";
import { BRIEF_PATH } from "../brief";
import { settledFromQuestions } from "../settled-answers";
import { briefContext } from "../brief-context";
import { DomainError } from "../errors";
import { ticketByRef } from "../ticket-reads";
import { verifyFindings } from "../verify-history";
import {
  type StartableStep,
  MAX_REFINE_RUNS_PER_TICKET,
  log,
  TASK_REPLACED_CAUSES,
} from "./shared";
import { refinePrompt } from "./refine-prompt";
import { RunDispatch } from "./dispatch";

/**
 * Whether a ticket may start a step, the step's prompt, and the ticket moves a start makes.
 */
export abstract class RunTicketChecks extends RunDispatch {
  /** Where the ticket's latest plan run stands, against the ticket and project policy now. */
  async planStateOf(
    ticket: Ticket,
    answered?: Question[],
    policy?: PlanApproval,
  ): Promise<PlanState> {
    const questions =
      answered ?? (await this.tracker.listQuestions({ ticketId: ticket.id, status: "answered" }));
    const current =
      policy ?? (await this.tracker.getProject(ticket.projectId))?.planApproval ?? "none";
    const runs = await this.runs.listForTicket(ticket.projectId, ticket.id);
    return planState(runs, ticketSnapshot(ticket, questions), current, this.now());
  }

  /** At most MAX_PLAN_RUNS_PER_TICKET plan runs; none while one is in flight. */
  protected async checkPlannable(ticket: Ticket, state: PlanState, capped = true): Promise<void> {
    if (state.kind === "planning") {
      throw new DomainError("run_limit", `${ticket.key} already has a plan task in flight`);
    }
    if (!capped) return;
    const plans = (await this.runs.listForTicket(ticket.projectId, ticket.id)).filter(
      (r) => r.step === "plan" && wasDispatched(r),
    );
    if (plans.length >= MAX_PLAN_RUNS_PER_TICKET) {
      throw new DomainError("run_limit", `${ticket.key} has had ${plans.length} plan tasks`, [
        `limit: ${MAX_PLAN_RUNS_PER_TICKET} per ticket; finish it by hand or set planApproval to none`,
      ]);
    }
  }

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
    approved: Run | null,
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
      approved,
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

  /** AI-458: the failed verdict a build after a failed verification should fix, if any. */
  protected async findingsFor(ticket: Ticket): Promise<string | null> {
    try {
      return verifyFindings(await this.tracker.listEvents(ticket.projectId, ticket.id));
    } catch (err) {
      // Optional context: a build still starts without it.
      log("WARNING", "verify findings unreadable", { ticket: ticket.key, error: String(err) });
      return null;
    }
  }

  protected async basePrompt(
    step: StartableStep,
    ticket: Ticket,
    repo: string,
    questions: Question[],
    approved: Run | null,
    reservedAdr: number | null,
    checks: readonly string[],
    previousRun?: Run,
  ): Promise<string> {
    if (step === "build") {
      return buildPrompt(
        ticket,
        repo,
        questions,
        approved?.plan ?? null,
        reservedAdr,
        await this.findingsFor(ticket),
        previousAttempt(previousRun),
        checks,
      );
    }
    if (step === "refine") {
      // AI-559: the epic's settled decisions apply to its children; refine must not re-ask them.
      const epicAnswers = ticket.parentId
        ? settledFromQuestions(
            await this.tracker.listQuestions({ ticketId: ticket.parentId, status: "answered" }),
          )
        : [];
      return refinePrompt(ticket, repo, questions, epicAnswers, previousAttempt(previousRun));
    }
    const runs = await this.runs.listForTicket(ticket.projectId, ticket.id);
    return planPrompt(ticket, repo, questions, runs, previousAttempt(previousRun));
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
      const mine = resolveWorker(ticket, project) === "me";
      throw new DomainError(
        "not_buildable",
        `${ticket.key} ${mine ? "is assigned to Andy" : "has no worker yet"}`,
        [mine ? "switch its worker to agent to let an agent build" : "pick a worker first"],
      );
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
    const dor = checkDor(ticket, open.length);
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
      (r) => r.step === "build" && wasDispatched(r),
    );
    if (builds.length >= MAX_BUILD_RUNS_PER_TICKET) {
      throw new DomainError("run_limit", `${ticket.key} has had ${builds.length} build tasks`, [
        `limit: ${MAX_BUILD_RUNS_PER_TICKET} per ticket; finish it by hand`,
      ]);
    }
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
          fields: { needsAttention: false },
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
