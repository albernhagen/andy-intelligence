// Andy's starts that wait for a free agent task slot (AI-899, ADR-0298).
import type { EventActor, Run, StartFailure, Ticket } from "@andy/contracts";
import { DomainError, GitHubLimited, GitHubUnanswered, SlotFull } from "../errors";
import { LiveCheckUnanswered } from "../live-check";
import { requireCan } from "../permissions";
import { flagStartFailed } from "../needs-you-reason";
import { startRefusalOf } from "../start-refusal";
import {
  log,
  QUEUED_TEXT,
  type QueuedStart,
  type QueuedStep,
  type StartableStep,
  type StartOutcome,
} from "./shared";
import { RunLiveChecks } from "./live-check";
import { urgentFirst } from "../urgent";

/** How long after GitHub's limit resets the queued starts are tried again (clock skew). */
export const LIMIT_RETRY_DELAY_MS = 30_000;

/** The queued line for a start that waits for GitHub: its API limit (AI-917), or an answer. */
export function limitQueuedText(step: StartableStep, err: GitHubLimited): string {
  const at = `${err.until.toISOString().slice(11, 16)} UTC`;
  return err instanceof GitHubUnanswered
    ? `Queued: GitHub didn't answer, so the task is tried again after ${at}`
    : `Queued: GitHub's API limit is used up, so the ${step} task starts after it resets at ${at}`;
}

/** What refused a queued start (AI-868); undefined when it is none of the five. */
function queuedRefusal(err: unknown, step: string): StartFailure | undefined {
  const refusedBy = startRefusalOf(err);
  return refusedBy && (step === "refine" || step === "build") ? { refusedBy, step } : undefined;
}

/** Starts the system holds for a cap (AI-857, AI-879): not Andy's answer to a flag, so it stays. */
const SYSTEM_WAITS: ReadonlySet<string> = new Set(["integrate", "preview-check"]);

/** Queueing Andy's start at a full slot, and starting queued starts when one frees. */
export abstract class RunQueuedStarts extends RunLiveChecks {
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
    opts: { afterPrClosed?: boolean } = {},
  ): Promise<StartOutcome> {
    return this.orQueue(projectId, ticketId, step, actor, async () => {
      requireCan(actor, "start_run", projectId);
      // `afterPrClosed` (fresh build): the tracker's link still says open until the webhook lands.
      if (step === "build" && !opts.afterPrClosed) await this.checkNoOpenPr(projectId, ticketId);
      return this.request(projectId, ticketId, step, actor);
    });
  }

  /**
   * AI-1435: the platform's own start of a build whose packages PR settled, queued like Andy's
   * when no slot is free. Every rule of an automatic start applies (`start`: caps, blockers).
   */
  async resumeBuild(projectId: string, ticketId: string): Promise<StartOutcome> {
    return this.orQueue(projectId, ticketId, "build", "system", () =>
      this.start(projectId, ticketId, "build"),
    );
  }

  /** Starts through `start`, or queues it when GitHub's limit is used up or no slot is free. */
  private async orQueue(
    projectId: string,
    ticketId: string,
    step: string,
    actor: EventActor,
    start: () => Promise<Run>,
  ): Promise<StartOutcome> {
    try {
      return { run: await start(), queued: null };
    } catch (err) {
      if (err instanceof GitHubLimited) {
        // AI-917: GitHub's API limit is used up: queued, started again after it resets.
        await this.retryAfterLimit(err.until);
        const queued = await this.queueStart(
          projectId,
          ticketId,
          step as StartableStep,
          actor,
          limitQueuedText(step as StartableStep, err),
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

  /** The integrator's start (AI-857), in `RunAgentTasks`; queued starts call it on each pass. */
  abstract integrateEpic(projectId: string, epicId: string): Promise<{ started: Run | null }>;

  /** A ticket's held preview check (AI-879), in `RunPreviewChecks`; queued starts call it on each pass. */
  abstract previewCheckTicket(
    projectId: string,
    ticketId: string,
  ): Promise<{ started: Run | null }>;

  /** The tickets' held preview checks (AI-879), in order; the first task started, or null. */
  private async startQueuedPreviewChecks(projectId: string, ids: string[]): Promise<Run | null> {
    let first: Run | null = null;
    for (const id of ids) {
      const { started } = await this.previewCheckTicket(projectId, id);
      first ??= started;
    }
    return first;
  }

  /** The system's held starts, integrators then preview checks (AI-857, AI-879); the first started. */
  private async startSystemWaits(
    projectId: string,
    queued: { t: { id: string }; step: string }[],
  ): Promise<Run | null> {
    const of = (step: string) => queued.flatMap((q) => (q.step === step ? [q.t.id] : []));
    const integrated = await this.startQueuedIntegrations(projectId, of("integrate"));
    const checked = await this.startQueuedPreviewChecks(projectId, of("preview-check"));
    return integrated ?? checked;
  }

  /** The epics' queued integrator starts (AI-857), in order; the first task started, or null. */
  private async startQueuedIntegrations(projectId: string, epicIds: string[]): Promise<Run | null> {
    let first: Run | null = null;
    for (const epicId of epicIds) {
      const { started } = await this.integrateEpic(projectId, epicId);
      first ??= started;
    }
    return first;
  }

  /**
   * Records a start that waits for a slot (AI-899): the step and when, the flag cleared with its
   * reason, one comment. A ticket already queued keeps its place in line. The integrator's wait
   * (AI-857) is the system's, not Andy's answer, so it leaves the epic's flag as it is.
   */
  async queueStart<S extends QueuedStep>(
    projectId: string,
    ticketId: string,
    step: S,
    actor: EventActor,
    message: string = QUEUED_TEXT[step],
  ): Promise<QueuedStart<S>> {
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
          ...(ticket.needsAttention && !SYSTEM_WAITS.has(step)
            ? { needsAttention: false, needsYouReason: null }
            : {}),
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

  /** Whether a refused queued start needs nothing more here: no flag, and the next one is tried. */
  private async isSettled(err: unknown, ticket: Ticket): Promise<boolean> {
    // AI-1468: the ticket already says what is missing, and left the queue.
    if (err instanceof LiveCheckUnanswered) return true;
    // Only this live check's evidence couldn't be read: it stays queued, the others may start.
    if (err instanceof GitHubUnanswered) {
      await this.retryAfterLimit(err.until);
      return true;
    }
    if (err instanceof GitHubLimited) return false;
    // A concurrent dispatch started it meanwhile: its run is the queued start.
    const active = await this.runs.listActive(ticket.projectId);
    if (!active.some((r) => r.ticketId === ticket.id)) return false;
    await this.clearQueued(ticket);
    return true;
  }

  /**
   * Starts the project's queued starts (AI-899), urgent tickets' first (AI-1151), then oldest
   * first, by Andy's start rules, until no slot is free. A start refused for any other reason leaves the queue and flags the ticket
   * with that reason, so it never waits silently. Never throws.
   */
  async startQueued(projectId: string): Promise<Run | null> {
    let first: Run | null = null;
    try {
      // AI-1151: urgent tickets' starts first, each group oldest first.
      const queued = urgentFirst(
        (await this.tracker.listTickets(projectId, { queued: true }))
          .flatMap((t) =>
            t.queuedStep && t.queuedAt ? [{ t, step: t.queuedStep, at: t.queuedAt }] : [],
          )
          .sort((a, b) => a.at.localeCompare(b.at)),
        (q) => q.t,
      );
      if (queued.length === 0) return null;
      const busy = new Set((await this.runs.listActive(projectId)).map((r) => r.ticketId));
      let capped = false;
      for (const { t: ticket, step } of queued.filter((q) => !SYSTEM_WAITS.has(q.step))) {
        if (busy.has(ticket.id)) {
          // Started some other way meanwhile (auto-build, a second press).
          await this.clearQueued(ticket);
          continue;
        }
        try {
          const run = await this.start(projectId, ticket.id, step, undefined, { byOwner: true });
          first ??= run;
          log("INFO", "queued start started", { ticket: ticket.key, step, runId: run.id });
        } catch (err) {
          if (err instanceof SlotFull) {
            capped = true;
            break;
          }
          if (await this.isSettled(err, ticket)) continue;
          // AI-917: every start fails until GitHub's limit resets; they stay queued for then.
          if (err instanceof GitHubLimited) {
            await this.retryAfterLimit(err.until);
            capped = true;
            break;
          }
          const message = err instanceof Error ? err.message : String(err);
          log("WARNING", "queued start refused", { ticket: ticket.key, step, error: message });
          await this.clearQueued(ticket);
          if (err instanceof DomainError && !ticket.needsAttention) {
            await flagStartFailed(
              this.tracker,
              ticket,
              `The queued ${step} task couldn't start: ${message}. Fix what it names, then start it again from the ticket.`,
              this.now(),
              { start: queuedRefusal(err, step), code: err.code },
            ).catch((e: unknown) =>
              log("ERROR", "queued start flag not written", {
                ticket: ticket.key,
                error: String(e),
              }),
            );
          }
        }
      }
      // AI-857, AI-879: the system's waiting starts, after Andy's, whenever his didn't stop on a
      // cap (a start of his that succeeded leaves them to try); a cap keeps each for the next pass.
      if (!capped) {
        const integrated = await this.startSystemWaits(projectId, queued);
        first ??= integrated;
      }
    } catch (err) {
      log("ERROR", "queued starts failed", { projectId, error: String(err) });
    }
    return first;
  }
}
