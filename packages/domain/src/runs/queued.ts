// Andy's starts that wait for a free agent task slot (AI-899, ADR-0298).
import type { EventActor, Run, Ticket } from "@andy/contracts";
import { DomainError, GitHubLimited, SlotFull } from "../errors";
import { flagForAndy } from "../needs-you-reason";
import { allTicketsMerged, integratorWait, integratorWaitText } from "../integrator";
import {
  log,
  QUEUED_TEXT,
  type QueuedStart,
  type StartableStep,
  type StartOutcome,
} from "./shared";
import { RunStarts } from "./start";

/** How long after GitHub's limit resets the queued starts are tried again (clock skew). */
export const LIMIT_RETRY_DELAY_MS = 30_000;

/** The queued line for a start that waits for GitHub's API limit (AI-917). */
export function limitQueuedText(step: StartableStep, until: Date): string {
  return `Queued: GitHub's API limit is used up, so the ${step} task starts after it resets at ${until.toISOString().slice(11, 16)} UTC`;
}

/** Queueing Andy's start at a full slot, and starting queued starts when one frees. */
export abstract class RunQueuedStarts extends RunStarts {
  /**
   * Andy's start (web, API, MCP), queued when no slot is free (AI-899, ADR-0298): at the
   * project's dial or the cap across all projects, the ticket records the step to start, its
   * Needs-you flag clears (the start is his answer to it), and dispatch starts it first when a
   * slot frees. Every other refusal is thrown as `request` throws it.
   */
  async requestOrQueue(
    projectId: string,
    ticketId: string,
    step: string,
    actor: EventActor,
  ): Promise<StartOutcome> {
    try {
      return { run: await this.request(projectId, ticketId, step, actor), queued: null };
    } catch (err) {
      if (err instanceof GitHubLimited) {
        // AI-917: GitHub's API limit is used up: queued, started again after it resets.
        await this.retryAfterLimit(err.until);
        const queued = await this.queueStart(
          projectId,
          ticketId,
          step as StartableStep,
          actor,
          limitQueuedText(step as StartableStep, err.until),
        );
        return { run: null, queued };
      }
      if (!(err instanceof SlotFull)) throw err;
      const queued = await this.queueStart(projectId, ticketId, step as StartableStep, actor);
      return { run: null, queued };
    }
  }

  /**
   * AI-917: one dispatch of every project just after GitHub's limit resets, so queued starts
   * and auto-build go on without waiting for the next webhook. Idempotent per minute; logs,
   * never throws (the next run end or webhook dispatches anyway).
   */
  async retryAfterLimit(until: Date): Promise<void> {
    if (!this.watchdog) return;
    const at = new Date(until.getTime() + LIMIT_RETRY_DELAY_MS).toISOString();
    try {
      await this.watchdog.scheduleCheck({ kind: "github_limit", at });
    } catch (err) {
      log("ERROR", "retry after GitHub's limit not queued", { at, error: String(err) });
    }
  }

  /**
   * Records a start that waits for a slot (AI-899): the step and when, the flag cleared with its
   * reason, one comment. A ticket already queued keeps its place in line.
   */
  async queueStart(
    projectId: string,
    ticketId: string,
    step: StartableStep,
    actor: EventActor,
    message: string = QUEUED_TEXT[step],
  ): Promise<QueuedStart> {
    const ticket = await this.requireTicket(projectId, ticketId);
    const at =
      ticket.queuedStep === step && ticket.queuedAt ? ticket.queuedAt : this.now().toISOString();
    await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          queuedStep: step,
          queuedAt: at,
          ...(ticket.needsAttention ? { needsAttention: false, needsYouReason: null } : {}),
        },
      },
      actor,
    );
    if (ticket.queuedStep !== step) {
      await this.tracker
        .addComment(projectId, ticketId, `${message}.`, "system")
        .catch((e: unknown) =>
          log("ERROR", "queued start comment not written", {
            ticket: ticket.key,
            error: String(e),
          }),
        );
    }
    log("INFO", "start queued for a free slot", { ticket: ticket.key, step });
    return { step, at, message };
  }

  /**
   * Starts the project's queued starts (AI-899), oldest first, by Andy's start rules, until no
   * slot is free. A start refused for any other reason leaves the queue and flags the ticket
   * with that reason, so it never waits silently. Never throws.
   */
  async startQueued(projectId: string): Promise<Run | null> {
    let first: Run | null = null;
    try {
      const queued = (await this.tracker.listTickets(projectId, { queued: true }))
        .flatMap((t) =>
          t.queuedStep && t.queuedAt ? [{ t, step: t.queuedStep, at: t.queuedAt }] : [],
        )
        .sort((a, b) => a.at.localeCompare(b.at));
      if (queued.length === 0) return null;
      const busy = new Set((await this.runs.listActive(projectId)).map((r) => r.ticketId));
      for (const { t: ticket, step } of queued) {
        if (busy.has(ticket.id)) {
          // Started some other way meanwhile (auto-build, a second press).
          await this.clearQueued(ticket);
          continue;
        }
        if (step === "integrate") {
          // AI-857: an epic's integrator a cap held; it keeps its place while a cap still does.
          const run = await this.startQueuedIntegration(ticket);
          first ??= run;
          continue;
        }
        try {
          const run = await this.start(projectId, ticket.id, step, undefined, { byOwner: true });
          first ??= run;
          log("INFO", "queued start started", { ticket: ticket.key, step, runId: run.id });
        } catch (err) {
          if (err instanceof SlotFull) break;
          // AI-917: every start fails until GitHub's limit resets; they stay queued for then.
          if (err instanceof GitHubLimited) {
            await this.retryAfterLimit(err.until);
            break;
          }
          // A concurrent dispatch started it meanwhile: its run is the queued start.
          if ((await this.runs.listActive(projectId)).some((r) => r.ticketId === ticket.id)) {
            await this.clearQueued(ticket);
            continue;
          }
          const message = err instanceof Error ? err.message : String(err);
          log("WARNING", "queued start refused", { ticket: ticket.key, step, error: message });
          await this.clearQueued(ticket);
          if (err instanceof DomainError && !ticket.needsAttention) {
            await flagForAndy(
              this.tracker,
              ticket,
              "start_failed",
              `The queued ${step} task couldn't start: ${message}. Fix what it names, then start it again from the ticket.`,
              this.now(),
            ).catch((e: unknown) =>
              log("ERROR", "queued start flag not written", {
                ticket: ticket.key,
                error: String(e),
              }),
            );
          }
        }
      }
    } catch (err) {
      log("ERROR", "queued starts failed", { projectId, error: String(err) });
    }
    return first;
  }

  /** Starts an epic's integrator (AI-857, ADR-0352); `RunAgentTasks` has it. */
  abstract requestIntegration(projectId: string, epicId: string): Promise<Run>;

  /**
   * The epic's last ticket merged (AI-857, ADR-0352): starts its one integrator task. A cap
   * (`integratorWait`) queues it on the epic with the wait reason, once; the next scheduler pass
   * tries again (`startQueued`). Skipped without a word when the project has no e2e command (its
   * settings already warn) or builds are off, or when one is queued or in flight for the epic.
   * Any other refusal is a comment on the epic. Never throws.
   */
  async integrateEpic(projectId: string, epicId: string): Promise<Run | null> {
    try {
      const epic = await this.tracker.getTicket(projectId, epicId);
      if (!epic || !allTicketsMerged(epic) || epic.queuedStep === "integrate") return null;
      const project = await this.tracker.getProject(projectId);
      if (!project?.buildEnabled || !project.e2eCommand) {
        log("INFO", "integrator skipped: no e2e command or builds off", { epic: epic.key });
        return null;
      }
      const active = await this.runs.listActive(projectId);
      if (active.some((r) => r.ticketId === epic.id && r.step === "integrate")) return null;
      try {
        const run = await this.requestIntegration(projectId, epic.id);
        log("INFO", "integrator started", { epic: epic.key, runId: run.id });
        return run;
      } catch (err) {
        const wait = err instanceof DomainError ? integratorWait(err.code) : null;
        const message = err instanceof Error ? err.message : String(err);
        if (!wait) {
          await this.integratorRefused(epic, message);
          return null;
        }
        if (err instanceof GitHubLimited) await this.retryAfterLimit(err.until);
        await this.tracker.updateTicket(
          projectId,
          epic.id,
          { fields: { queuedStep: "integrate", queuedAt: this.now().toISOString() } },
          "system",
        );
        log("INFO", "integrator waits", { epic: epic.key, reason: wait, error: message });
        await this.tracker
          .addComment(projectId, epic.id, integratorWaitText(wait, message), "system")
          .catch((e: unknown) =>
            log("ERROR", "integrator wait comment not written", {
              ticket: epic.key,
              error: String(e),
            }),
          );
        return null;
      }
    } catch (err) {
      log("ERROR", "integrator start failed", { projectId, epicId, error: String(err) });
      return null;
    }
  }

  /** A queued integrator's retry on a scheduler pass (AI-857): waits on while a cap holds it. */
  private async startQueuedIntegration(epic: Ticket): Promise<Run | null> {
    try {
      const run = await this.requestIntegration(epic.projectId, epic.id);
      await this.clearQueued(epic);
      log("INFO", "queued integrator started", { ticket: epic.key, runId: run.id });
      return run;
    } catch (err) {
      const wait = err instanceof DomainError ? integratorWait(err.code) : null;
      const message = err instanceof Error ? err.message : String(err);
      if (wait) {
        if (err instanceof GitHubLimited) await this.retryAfterLimit(err.until);
        log("INFO", "integrator waits", { ticket: epic.key, reason: wait, error: message });
        return null;
      }
      await this.clearQueued(epic);
      await this.integratorRefused(epic, message);
      return null;
    }
  }

  /** A final refusal: logged, and one comment on the epic saying why. Never throws. */
  private async integratorRefused(epic: Ticket, message: string): Promise<void> {
    log("WARNING", "integrator refused", { ticket: epic.key, error: message });
    await this.tracker
      .addComment(epic.projectId, epic.id, `The integrator couldn't start: ${message}.`, "system")
      .catch((e: unknown) =>
        log("ERROR", "integrator comment not written", { ticket: epic.key, error: String(e) }),
      );
  }
}
