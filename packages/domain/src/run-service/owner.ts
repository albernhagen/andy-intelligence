import {
  PLAN_REASON_MAX,
  WorkTrackerError,
  notFound,
  type EventActor,
  type Run,
} from "@andy/contracts";
import { systemReasonOf } from "../needs-you-reason";
import { DomainError } from "../errors";
import { requireCan } from "../permissions";
import { log } from "./shared";
import { RunStarts } from "./starts";

/** The owner's own starts and plan decisions (AI-727). */
export abstract class RunOwnerActions extends RunStarts {
  /**
   * A run the owner asks for (UI, API, MCP): owner-only (`start_run`, AI-19), then `start`. The
   * dispatchers, the watchdog's retry and an approved plan call `start` directly: those are the
   * rules starting runs, not a request.
   */
  async request(
    projectId: string,
    ticketId: string,
    step: string,
    actor: EventActor,
  ): Promise<Run> {
    requireCan(actor, "start_run", projectId);
    // Andy's own start: the per-ticket run caps bound automatic spend only (ADR-0191, AI-656),
    // so a Needs-you box's restart after a cap runs instead of failing the same way.
    return this.start(projectId, ticketId, step, undefined, { byOwner: true });
  }

  /**
   * Andy's decision on a plan run (ADR-0050). Owner-only (`decide_plan`, AI-19): agents and the
   * system are refused. Only the ticket's latest plan run, once
   * succeeded and undecided, can be decided; a stale plan can be rejected but not approved.
   * Approving clears the flag and starts the build with the plan in its prompt; if the build
   * can't start now (a run in flight, builds off), the approval stands and the build starts
   * later (the dispatcher, or Andy's next start). Rejecting needs a reason, keeps the ticket
   * flagged and starts nothing: the next plan run, started by Andy, sees the reason.
   */
  async decidePlan(
    projectId: string,
    ticketId: string,
    runId: string,
    input: { decision: "approved" | "rejected"; reason?: string | null },
    decider: { actor: EventActor; email: string },
  ): Promise<{ run: Run; build: Run | null; buildError: string | null }> {
    requireCan(decider.actor, "decide_plan", projectId);
    const reason = input.reason?.trim() || null;
    if (input.decision === "rejected" && !reason) {
      throw new DomainError("plan_not_decidable", "a rejection needs a reason", [
        "the next plan task sees it",
      ]);
    }
    if (reason && reason.length > PLAN_REASON_MAX) {
      throw new DomainError(
        "plan_not_decidable",
        `the reason is over ${PLAN_REASON_MAX} characters`,
      );
    }
    const ticket = await this.requireTicket(projectId, ticketId);
    const run = await this.runs.get(runId);
    if (!run || run.projectId !== projectId || run.ticketId !== ticketId || run.step !== "plan") {
      throw notFound("plan task", runId);
    }
    const questions = await this.tracker.listQuestions({ ticketId, status: "answered" });
    const state = await this.planStateOf(ticket, questions);
    const latest = state.kind === "none" ? null : state.run;
    if (latest?.id !== run.id) {
      throw new DomainError("plan_not_decidable", `run ${runId} isn't ${ticket.key}'s latest plan`);
    }
    if (state.kind === "approved" || state.kind === "rejected") {
      throw new DomainError("plan_not_decidable", `this plan was already ${state.kind}`);
    }
    if (state.kind === "planning") {
      throw new DomainError("plan_not_decidable", "the plan task hasn't finished");
    }
    if (state.kind === "stale" && input.decision === "approved") {
      throw new DomainError("plan_not_decidable", "this plan is stale: start a new plan task", [
        "the ticket or the project's plan approval changed since it was planned, or the plan is over 72 hours old",
      ]);
    }
    let decided: Run;
    try {
      // Write-once in the store: of two racing decisions (a double click, UI and MCP), one wins.
      decided = await this.runs.update(
        run.id,
        {
          planDecision: {
            decision: input.decision,
            reason,
            by: decider.email,
            at: this.now().toISOString(),
          },
        },
        ["succeeded"],
      );
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        throw new DomainError("plan_not_decidable", "this plan was already decided");
      }
      throw err;
    }
    log("INFO", "plan decided", { runId, ticket: ticket.key, decision: input.decision });
    const approved = input.decision === "approved";
    // Rejecting keeps the ticket flagged. Approving leaves the flag as it is: the build's start
    // clears it (markInProgress), so a build that can't start yet stays in Needs-you.
    if (!approved) {
      await this.tracker.updateTicket(
        projectId,
        ticketId,
        {
          fields: {
            needsAttention: true,
            needsYouReason: systemReasonOf(
              "plan_rejected",
              reason ? `Plan rejected: ${reason}` : "Plan rejected.",
              this.now(),
            ),
          },
        },
        decider.actor,
      );
    }
    await this.tracker.addComment(
      projectId,
      ticketId,
      approved
        ? `Plan approved (${run.id})${reason ? `: ${reason}` : "."}`
        : `Plan rejected (${run.id}): ${reason}`,
      decider.actor,
    );
    if (!approved) return { run: decided, build: null, buildError: null };
    try {
      return {
        run: decided,
        build: await this.start(projectId, ticketId, "build"),
        buildError: null,
      };
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      log("WARNING", "build not started after plan approval", { runId, error: err.message });
      await this.tracker.addComment(
        projectId,
        ticketId,
        `Needs you: the plan is approved, but the build didn't start yet: ${err.message}. Start it from the ticket when the project is free (auto-build starts it on its own once the flag is cleared).`,
        "system",
      );
      return { run: decided, build: null, buildError: err.message };
    }
  }
}
