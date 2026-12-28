import {
  compareRanks,
  TicketKey,
  WorkTrackerError,
  notFound,
  type EventActor,
  type Project,
  type Question,
  type RoutingConfigStore,
  type Run,
  type RunStore,
  type Ticket,
  type WatchdogQueue,
  type WorkTracker,
} from "@andy/contracts";
import { onlyToMerge, questionsFlag } from "./needs-you-reason";
import { mergeHoldFor } from "./merge-hold-flags";
import { pullRequestRef, waitingRun } from "./waiting-merges";
import { rankBetween } from "./ranks";
import { ProjectTickets } from "./ticket-snapshots";
import { cascadesFrom } from "./overrides";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "tickets", ...fields }));
}

/** Starts the repair refine after an accept (AI-1024); resolves whether it started, never throws. */
export type HeldAcceptedHook = (
  projectId: string,
  ticketId: string,
  actor: EventActor,
) => Promise<boolean>;

/** Stops a ticket's runs in flight before it is cancelled; RunService implements it. */
export interface RunCanceller {
  cancelForTicket(projectId: string, ticketId: string): Promise<Run[]>;
  /** The ticket's runs queued or running; a session's backward move waits for them (ADR-0163). */
  activeForTicket?(projectId: string, ticketId: string): Promise<Run[]>;
}

/**
 * The fields, hooks and shared reads under `TicketService` (tickets.ts). The service is split
 * into layers by file only to keep each file small (AI-1109): this one, then `TicketMoves`
 * (ticket-moves.ts), then `TicketQuestions` (ticket-questions.ts), then `TicketService`.
 */
export class TicketServiceBase {
  constructor(
    protected readonly tracker: WorkTracker,
    protected readonly runs: RunCanceller | null = null,
    /**
     * Starts the next waiting run when one may be waiting (the build and refine dispatchers,
     * ADR-0063, ADR-0075): after a ticket enters Up next, after its last open question is
     * answered, after a ticket reaches Ready, and after a cancel stops a run. It never throws.
     */
    protected readonly dispatchNext: ((projectId: string) => Promise<unknown>) | null = null,
    protected readonly now: () => Date = () => new Date(),
    /** The routing configs (AI-230: M9.3); null reads `DEFAULT_ROUTING`, as runs do. */
    protected readonly routingStore: RoutingConfigStore | null = null,
    /** AI-319: each project's tickets through the snapshot, so Needs-you reads only what changed. */
    protected readonly projectTickets: ProjectTickets = new ProjectTickets(tracker),
    /**
     * After a ticket enters Verifying (AI-181): queues its 2-hour Needs-you check
     * (`VerifyingChecks.entered`). AI-1012: also after a hand or session move into Ready for
     * review (the ticket's stage says which), for the no-PR check. It never throws.
     */
    protected readonly enteredVerifying: ((ticket: Ticket) => Promise<void>) | null = null,
    /**
     * After a question is answered (AI-481): an epic breakdown's last open decision starts its
     * redraft with the answers. It never throws: the answer stands whatever it does.
     */
    protected readonly answered:
      ((question: Question, actor: EventActor) => Promise<void>) | null = null,
  ) {}

  /**
   * After a ticket reaches Done or is cancelled (AI-654: a platform fix restarts, or hands back,
   * the tickets waiting on it).
   */
  protected ticketClosed: ((ticket: Ticket) => Promise<void>) | null = null;

  /** Wired after construction: the platform fixer is built with the runs. */
  setTicketClosed(hook: ((ticket: Ticket) => Promise<void>) | null): void {
    this.ticketClosed = hook;
  }

  /**
   * AI-1286: flags the held hand-off steps a closed ticket was the last blocker of. Unlike the
   * closed hook it may throw: on the queue a failure makes the delivery fail, so it is retried.
   */
  protected heldRelease: ((ticket: Ticket) => Promise<void>) | null = null;

  setHeldRelease(release: ((ticket: Ticket) => Promise<void>) | null): void {
    this.heldRelease = release;
  }

  /**
   * After Andy accepts a held question and the Ready checklist still misses fields (AI-1024):
   * starts the ready-repair refine for them as his own Do all (`AutopilotRoutine.actNow`), so
   * his click doesn't leave the ticket in Needs-you. Resolves whether it started; never throws.
   */
  protected heldAccepted:
    ((projectId: string, ticketId: string, actor: EventActor) => Promise<unknown>) | null = null;

  /** Wired after construction: the Autopilot routine is built with the runs. */
  setHeldAccepted(hook: HeldAcceptedHook | null): void {
    this.heldAccepted = hook;
  }

  /**
   * AI-1088: the queue a held accept's repair refine and a closed ticket's follow-ups run on, after
   * the user's action answered (`finishHeldAccept`, `finishClosed`); null runs them inline.
   */
  protected followUps: Pick<WatchdogQueue, "scheduleCheck"> | null = null;

  setFollowUpQueue(queue: Pick<WatchdogQueue, "scheduleCheck"> | null): void {
    this.followUps = queue;
  }

  /**
   * AI-872: the build runs the To merge list reads (`WaitingMergesReader`). A `merge_hold` flag
   * leaves Needs-you only when they put its PR on that list; null keeps every flag in Needs-you.
   */
  protected toMergeRuns: Pick<RunStore, "listForTicket"> | null = null;

  /** Wired after construction: the run store is built with the runs. */
  setToMergeRuns(runs: Pick<RunStore, "listForTicket"> | null): void {
    this.toMergeRuns = runs;
  }

  /**
   * Whether the To merge list shows this ticket's `merge_hold` PR, read as `WaitingMergesReader`
   * does (in review, latest build PR left for Andy alone). Anything else keeps the flag a
   * Needs-you row, so a stale or session-PR flag never drops out of both lists.
   */
  protected async listedToMerge(t: Ticket): Promise<boolean> {
    if (!this.toMergeRuns || !onlyToMerge(t) || t.stage !== "ready_for_review") return false;
    const run = waitingRun(await this.toMergeRuns.listForTicket(t.projectId, t.id, "build"));
    const ref = run ? pullRequestRef(run.links.pullRequest) : null;
    return ref !== null && mergeHoldFor(t, ref.number);
  }

  /** Runs the closed hook; logs, never throws: the move stands either way. */
  protected async closedHook(ticket: Ticket): Promise<void> {
    if (!this.ticketClosed) return;
    await this.ticketClosed(ticket).catch((err: unknown) =>
      log("ERROR", "ticket-closed hook failed", { ticket: ticket.key, error: String(err) }),
    );
  }

  /** Puts an Ideas ticket into Up next at `rank`; the caller wakes the queue. */
  protected async enterUpNext(ticket: Ticket, rank: string, actor: EventActor): Promise<Ticket> {
    const { projectId, id: ticketId } = ticket;
    const open = await this.openQuestionCount(ticketId);
    return this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          upNextRank: rank,
          upNextAt: this.now().toISOString(),
          sentBackReason: null,
          // Pulling it forward is Andy's decision, so an old flag doesn't hold it back.
          ...questionsFlag(open > 0, this.now()),
        },
        ifUpdatedAt: ticket.updatedAt,
      },
      actor,
    );
  }

  /** A rank after the last Up next ticket. */
  protected async endOfUpNext(projectId: string): Promise<string> {
    return rankBetween(await this.endOfUpNextRank(projectId), null);
  }

  /**
   * The last Up next rank in the project, or null when the lane is empty. Reads only the Up next
   * lane, not all of Ideas (AI-895).
   */
  protected async endOfUpNextRank(projectId: string): Promise<string | null> {
    const ranks = (await this.tracker.listTickets(projectId, { upNext: true }))
      .flatMap((t) => t.upNextRank ?? [])
      .sort(compareRanks);
    return ranks.at(-1) ?? null;
  }

  /** The ticket's epic when its overrides cascade (AI-116); one read when it has a parent. */
  protected async epicFor(ticket: Ticket): Promise<Ticket | null> {
    if (!ticket.parentId) return null;
    return cascadesFrom(await this.tracker.getTicket(ticket.projectId, ticket.parentId));
  }

  /** "AI-42" → the ticket. A project's id is its key lowercased (WorkTracker contract). */
  async findByKey(key: string): Promise<Ticket> {
    if (!TicketKey.safeParse(key).success) throw notFound("ticket", key);
    const projectId = key.slice(0, key.lastIndexOf("-")).toLowerCase();
    const ticket = await this.tracker.getTicketByKey(projectId, key);
    if (!ticket) throw notFound("ticket", key);
    return ticket;
  }

  protected async requireProject(projectId: string): Promise<Project> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    return project;
  }

  protected async require(projectId: string, ticketId: string): Promise<Ticket> {
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) throw notFound("ticket", ticketId);
    return ticket;
  }

  /** A question answered meanwhile is skipped (`conflict`); it is no longer open either way. */
  protected async withdrawOpenQuestions(ticketId: string, actor: EventActor): Promise<void> {
    for (const q of await this.tracker.listQuestions({ ticketId, status: "open" })) {
      try {
        await this.tracker.withdrawQuestion(q.id, actor);
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
  }

  protected async openQuestionCount(ticketId: string): Promise<number> {
    return (await this.tracker.listQuestions({ ticketId, status: "open" })).length;
  }
}
