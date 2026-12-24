import {
  DEFAULT_ROUTING,
  NewTicket,
  Stage,
  compareRanks,
  TicketKey,
  WorkTrackerError,
  notFound,
  type AnsweredVia,
  type EventActor,
  type MergeMode,
  type NewQuestion,
  type Project,
  type Question,
  type RoutingConfigStore,
  type Run,
  type RunStore,
  type Ticket,
  type TicketVerification,
  type TicketEvent,
  type TicketFields,
  type TicketRouting,
  type WatchdogQueue,
  type Worker,
  type WorkerChoice,
  type WorkerView,
  type WorkTracker,
} from "@andy/contracts";
import { checkDor, heldGaps, isHeld, type DorResult } from "./dor";
import { recomputeEpicStage } from "./epic-state";
import { e2eCloseRefusal } from "./integrate";
import { DomainError } from "./errors";
import {
  onlyToMerge,
  questionsFlag,
  questionsReason,
  systemReasonOf,
  type FlagWhy,
} from "./needs-you-reason";
import { readySkip, readySkipText } from "./next-up";
import { can, isOwner, requireCan } from "./permissions";
import { isSessionRouteFlag } from "./protected-route";
import { mergeSiblingQuestions, questionMatchKey, siblingsOf } from "./merged-questions";
import { mergeHoldFor } from "./merge-hold-flags";
import { pullRequestRef, toMergeCandidates, waitingRun } from "./waiting-merges";
import { inboxCards, waitingCounts, type NeedsYou } from "./inbox-order";
import { waitingBehind } from "./needs-you-decisions-behind";
import {
  blockerKeys,
  blockerProblem,
  needsCheckProblem,
  outcomeProblem,
  parentProblem,
  projectOfKey,
  reorderRank,
  type ReorderAnchor,
} from "./ticket-edits";
import { blockerChain, parentChain } from "./ticket-reads";
import { MAX_OPEN_QUESTIONS_PER_TICKET, assumptionQuestion } from "./refine-gate";
import { rankBetween } from "./ranks";
import { ProjectTickets } from "./ticket-snapshots";
import { isDispatchable, resolveWorker, workerView } from "./worker";
import { cascadesFrom, epicOf, withEpicOverrides } from "./overrides";
import { requireOverrideNotLooser } from "./merge-mode";
import { routeLayers } from "./route-layers";
import { dispatchCheckAt, queuedSoon } from "./dispatch-soon";
import {
  canTransition,
  isBackwardMove,
  isForwardMove,
  pullRequestPath,
  type PullRequestTarget,
} from "./stages";
import { isUrgent } from "./urgent";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "tickets", ...fields }));
}

export { DomainError } from "./errors";

/** Fields callers may edit; `dorStatus` is always computed here. */
/** ADR-0131: a milestone is attached only through `MilestoneService` (owner, logged). */
/** ADR-0239: `verification` is written only by a verify verdict's move (`MoveOptions`). */
export type EditableFields = Omit<
  TicketFields,
  "dorStatus" | "milestoneId" | "verification" | "e2e"
>;

/** The edits only the owner may make, each checked only when it changes the ticket. */
function requireOwnerEdits(current: Ticket, fields: EditableFields, actor: EventActor): void {
  // ADR-0164: turning the check off closes a waiting epic, so only the owner changes it.
  if (fields.needsCheck !== undefined && fields.needsCheck !== current.needsCheck) {
    requireCan(actor, "epic_check", current.projectId);
  }
  // AI-1151 (ADR-0517): Urgent moves a ticket ahead of every other for a free slot.
  if (fields.urgent !== undefined && fields.urgent !== isUrgent(current)) {
    requireCan(actor, "mark_urgent", current.projectId);
  }
}

/** Most tickets one Up next batch moves (AI-999): a cap on the reads and writes it fans out to. */
export const MAX_UP_NEXT_BATCH = 50;

/** Why a ticket in an Up next batch didn't move. */
export type UpNextSkipReason = "not_found" | "not_in_backlog" | "already_up_next" | "changed";

export interface UpNextSkip {
  ticketId: string;
  key: string | null;
  reason: UpNextSkipReason;
}

export interface UpNextBatchResult {
  /** Entered Up next, in the order given. */
  moved: Ticket[];
  skipped: UpNextSkip[];
}

/** One ticket at a glance: where it is, what blocks Ready, and what happened lately. */
export interface TicketStatus {
  ticket: Ticket;
  readiness: DorResult;
  questions: Question[];
  recentEvents: TicketEvent[];
  worker: Worker;
  /**
   * Its build worker, tier and route, and the layer that set each (AI-282: M9). null when the
   * routing configs can't be read: the rest of the status still answers, and the error is logged.
   */
  routing: TicketRouting | null;
}

/** Every project with its unarchived ticket count per stage, plus the size of the Needs-you inbox. */
export interface Overview {
  projects: {
    key: string;
    name: string;
    ticketsByStage: Record<Stage, number>;
    dispatch: Pick<Project, "runsAtOnce" | "paused" | "lastDispatch">;
  }[];
  /** Tickets waiting on Andy, as the header counts them (AI-347); `stale` is the Done part. */
  needsYou: { tickets: number; stale: number };
}

/** How many history events `status` returns, newest last. */
export const RECENT_EVENTS = 5;

/** Stages a ticket can be archived in (AI-15: Cancel and archive tickets). */
export const ARCHIVABLE_STAGES: readonly Stage[] = ["done", "cancelled"];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** How many concurrent writes a PR walk re-reads past before it gives up (ADR-0067). */
export const PULL_REQUEST_CONFLICT_RETRIES = 3;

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

export interface MoveOptions {
  force?: boolean;
  reason?: string | null;
  /**
   * AI-458 (ADR-0184): a ticket leaving Verifying for In progress isn't flagged Needs-you,
   * because a fix build is queued for it. Only the verify verdict's own move sets it.
   */
  fixQueued?: boolean;
  /**
   * ADR-0239: how a verify verdict's move to Done was verified. Only the system's moves to Done
   * set it; every other move clears it.
   */
  verification?: TicketVerification;
}

/**
 * Ticket rules on top of a WorkTracker: stage machine, Ready checklist, Needs-you flag.
 * Derived fields (dorStatus, needsAttention) are written as a follow-up update by "system"; that
 * second write isn't atomic with the first, which is acceptable for a single user and is
 * corrected by the next change to the ticket.
 */
export class TicketService {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly runs: RunCanceller | null = null,
    /**
     * Starts the next waiting run when one may be waiting (the build and refine dispatchers,
     * ADR-0063, ADR-0075): after a ticket enters Up next, after its last open question is
     * answered, after a ticket reaches Ready, and after a cancel stops a run. It never throws.
     */
    private readonly dispatchNext: ((projectId: string) => Promise<unknown>) | null = null,
    private readonly now: () => Date = () => new Date(),
    /** The routing configs (AI-230: M9.3); null reads `DEFAULT_ROUTING`, as runs do. */
    private readonly routingStore: RoutingConfigStore | null = null,
    /** AI-319: each project's tickets through the snapshot, so Needs-you reads only what changed. */
    private readonly projectTickets: ProjectTickets = new ProjectTickets(tracker),
    /**
     * After a ticket enters Verifying (AI-181): queues its 2-hour Needs-you check
     * (`VerifyingChecks.entered`). AI-1012: also after a hand or session move into Ready for
     * review (the ticket's stage says which), for the no-PR check. It never throws.
     */
    private readonly enteredVerifying: ((ticket: Ticket) => Promise<void>) | null = null,
    /**
     * After a question is answered (AI-481): an epic breakdown's last open decision starts its
     * redraft with the answers. It never throws: the answer stands whatever it does.
     */
    private readonly answered:
      ((question: Question, actor: EventActor) => Promise<void>) | null = null,
  ) {}

  /**
   * After a ticket reaches Done or is cancelled (AI-654: a platform fix restarts, or hands back,
   * the tickets waiting on it).
   */
  private ticketClosed: ((ticket: Ticket) => Promise<void>) | null = null;

  /** Wired after construction: the platform fixer is built with the runs. */
  setTicketClosed(hook: ((ticket: Ticket) => Promise<void>) | null): void {
    this.ticketClosed = hook;
  }

  /**
   * After Andy accepts a held question and the Ready checklist still misses fields (AI-1024):
   * starts the ready-repair refine for them as his own Do all (`AutopilotRoutine.actNow`), so
   * his click doesn't leave the ticket in Needs-you. Resolves whether it started; never throws.
   */
  private heldAccepted:
    ((projectId: string, ticketId: string, actor: EventActor) => Promise<unknown>) | null = null;

  /** Wired after construction: the Autopilot routine is built with the runs. */
  setHeldAccepted(hook: HeldAcceptedHook | null): void {
    this.heldAccepted = hook;
  }

  /**
   * AI-1088: the queue a held accept's repair refine and a closed ticket's follow-ups run on, after
   * the user's action answered (`finishHeldAccept`, `finishClosed`); null runs them inline.
   */
  private followUps: Pick<WatchdogQueue, "scheduleCheck"> | null = null;

  setFollowUpQueue(queue: Pick<WatchdogQueue, "scheduleCheck"> | null): void {
    this.followUps = queue;
  }

  /**
   * AI-872: the build runs the To merge list reads (`WaitingMergesReader`). A `merge_hold` flag
   * leaves Needs-you only when they put its PR on that list; null keeps every flag in Needs-you.
   */
  private toMergeRuns: Pick<RunStore, "listForTicket"> | null = null;

  /** Wired after construction: the run store is built with the runs. */
  setToMergeRuns(runs: Pick<RunStore, "listForTicket"> | null): void {
    this.toMergeRuns = runs;
  }

  /**
   * Whether the To merge list shows this ticket's `merge_hold` PR, read as `WaitingMergesReader`
   * does (in review, latest build PR left for Andy alone). Anything else keeps the flag a
   * Needs-you row, so a stale or session-PR flag never drops out of both lists.
   */
  private async listedToMerge(t: Ticket): Promise<boolean> {
    if (!this.toMergeRuns || !onlyToMerge(t) || t.stage !== "ready_for_review") return false;
    const run = waitingRun(await this.toMergeRuns.listForTicket(t.projectId, t.id, "build"));
    const ref = run ? pullRequestRef(run.links.pullRequest) : null;
    return ref !== null && mergeHoldFor(t, ref.number);
  }

  /** Runs the closed hook; logs, never throws: the move stands either way. */
  private async closedHook(ticket: Ticket): Promise<void> {
    if (!this.ticketClosed) return;
    await this.ticketClosed(ticket).catch((err: unknown) =>
      log("ERROR", "ticket-closed hook failed", { ticket: ticket.key, error: String(err) }),
    );
  }

  /** A new ticket lands in Ideas and costs nothing, unless `upNext` pulls it forward (ADR-0075). */
  async create(
    projectId: string,
    input: NewTicket,
    actor: EventActor,
    { upNext = false, urgent = false }: { upNext?: boolean; urgent?: boolean } = {},
  ): Promise<Ticket> {
    const parsed = NewTicket.parse(input);
    const badOutcome = outcomeProblem(parsed) ?? needsCheckProblem(parsed);
    if (badOutcome) throw new DomainError("invalid_field", badOutcome);
    // AI-1150: checked before the ticket exists, so a refused mark leaves nothing half made.
    if (urgent) requireCan(actor, "mark_urgent", projectId);
    await this.checkMergeModeOverride(projectId, parsed.overrides?.mergeMode);
    const parentId = parsed.parentId && (await this.parentIdOf(projectId, parsed.parentId));
    const sourceTicketId =
      parsed.sourceTicketId && (await this.sourceIdOf(projectId, parsed.sourceTicketId, null));
    const dorStatus = checkDor(parsed, 0).met ? "met" : "not_met";
    const created = await this.tracker.createTicket(
      projectId,
      { ...parsed, parentId, sourceTicketId, dorStatus },
      actor,
    );
    // AI-1150: an ordinary edit, so the history records who marked it, as on the ticket page.
    const ticket = urgent
      ? await this.update(projectId, created.id, { urgent: true }, actor)
      : created;
    return upNext ? this.setUpNext(projectId, ticket.id, { upNext: true }, actor) : ticket;
  }

  /**
   * A new ticket's parent, given as a key or an id (AI-130): the epic's id, or a refusal, as
   * `reparentByKey` and `update` refuse. A new ticket has no children, so no cycle check.
   */
  private async parentIdOf(projectId: string, parent: string): Promise<string> {
    const found =
      (projectOfKey(parent) === null ? await this.tracker.getTicket(projectId, parent) : null) ??
      (await this.tracker.getTicketByKey(projectId, parent));
    if (!found) throw new DomainError("invalid_reference", `${parent} is not in this project`);
    if (found.type !== "epic") {
      throw new DomainError("invalid_reference", `${found.key} is not an epic`);
    }
    return found.id;
  }

  /**
   * AI-1198: a ticket's source, given as a key or an id: the id of a ticket in the same project
   * other than `self`, or a refusal before anything is written.
   */
  private async sourceIdOf(projectId: string, source: string, self: string | null) {
    const found =
      // Ticket ids are UUIDs: anything else is never read as a storage path.
      (UUID.test(source) ? await this.tracker.getTicket(projectId, source) : null) ??
      (projectOfKey(source) !== null ? await this.tracker.getTicketByKey(projectId, source) : null);
    if (!found) throw new DomainError("invalid_reference", `${source} is not in this project`);
    if (found.id === self) {
      throw new DomainError("invalid_reference", `${found.key} can't be its own source`);
    }
    return found.id;
  }

  /**
   * Moves a Backlog ticket between Ideas and Up next, or reorders it in Up next (ADR-0075).
   * Entering is the refine trigger. Leaving withdraws its open questions: refine asks afresh on
   * the next entry, and a promoted assumption goes back to being an assumption.
   */
  async setUpNext(
    projectId: string,
    ticketId: string,
    { upNext, rank = null }: { upNext: boolean; rank?: string | null },
    actor: EventActor,
  ): Promise<Ticket> {
    const ticket = await this.require(projectId, ticketId);
    if (ticket.stage !== "backlog") {
      throw new DomainError("invalid_transition", `${ticket.key} is not in Backlog`);
    }
    const inUpNext = ticket.upNextRank !== null;
    if (!upNext) {
      if (!inUpNext) return ticket;
      await this.withdrawOpenQuestions(ticketId, actor);
      return this.tracker.updateTicket(
        projectId,
        ticketId,
        {
          fields: {
            upNextRank: null,
            upNextAt: null,
            needsAttention: false,
            refineAssumptions: ticket.refineAssumptions.map((a) =>
              a.status === "promoted" ? { ...a, status: "assumed", questionId: null } : a,
            ),
          },
          ifUpdatedAt: ticket.updatedAt,
        },
        actor,
      );
    }
    if (inUpNext) {
      if (!rank) return ticket;
      return this.tracker.updateTicket(
        projectId,
        ticketId,
        { fields: { upNextRank: rank }, ifUpdatedAt: ticket.updatedAt },
        actor,
      );
    }
    const entered = await this.enterUpNext(
      ticket,
      rank ?? (await this.endOfUpNext(projectId)),
      actor,
    );
    await this.dispatchNext?.(projectId);
    return entered;
  }

  /**
   * Moves several Ideas to Up next in one go (AI-999), in the order given, after the ones
   * already there. Each one is checked and written as `setUpNext` would; one that can't move is
   * skipped with its reason and the rest still move. The build queue wakes once, at the end.
   */
  async setUpNextMany(
    projectId: string,
    ticketIds: readonly string[],
    actor: EventActor,
  ): Promise<UpNextBatchResult> {
    requireCan(actor, "set_up_next", projectId);
    const ids = [...new Set(ticketIds)];
    if (ids.length === 0) throw new DomainError("invalid_transition", "Pick at least one ticket");
    if (ids.length > MAX_UP_NEXT_BATCH) {
      throw new DomainError(
        "invalid_transition",
        `At most ${MAX_UP_NEXT_BATCH} tickets at once; ${ids.length} were picked`,
      );
    }
    const backlog = await this.tracker.listTickets(projectId, { stage: "backlog" });
    const byId = new Map(backlog.map((t) => [t.id, t]));
    let last =
      backlog
        .flatMap((t) => t.upNextRank ?? [])
        .sort(compareRanks)
        .at(-1) ?? null;
    const moved: Ticket[] = [];
    const skipped: UpNextSkip[] = [];
    for (const id of ids) {
      const ticket = byId.get(id) ?? (await this.tracker.getTicket(projectId, id));
      if (!ticket) {
        skipped.push({ ticketId: id, key: null, reason: "not_found" });
        continue;
      }
      if (ticket.stage !== "backlog") {
        skipped.push({ ticketId: id, key: ticket.key, reason: "not_in_backlog" });
        continue;
      }
      if (ticket.upNextRank !== null) {
        skipped.push({ ticketId: id, key: ticket.key, reason: "already_up_next" });
        continue;
      }
      const rank = rankBetween(last, null);
      try {
        moved.push(await this.enterUpNext(ticket, rank, actor));
        last = rank;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
        // Changed since the read (ifUpdatedAt): skip it, the others still move.
        skipped.push({ ticketId: id, key: ticket.key, reason: "changed" });
      }
    }
    if (moved.length > 0) await this.dispatchNext?.(projectId);
    log("INFO", "up next batch", { projectId, moved: moved.length, skipped: skipped.length });
    return { moved, skipped };
  }

  /** Puts an Ideas ticket into Up next at `rank`; the caller wakes the queue. */
  private async enterUpNext(ticket: Ticket, rank: string, actor: EventActor): Promise<Ticket> {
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
  private async endOfUpNext(projectId: string): Promise<string> {
    return rankBetween(await this.endOfUpNextRank(projectId), null);
  }

  /**
   * AI-639: an approved plan's stories go on to build without another click. Each one still in
   * Ideas, in draft order: Definition of Ready met: Ready (auto-build takes it); otherwise: Up
   * next (auto-refine readies it). Epics never move (their state follows their stories), and a
   * story moved since it was created is left where it is. Used by epic breakdown and plan change
   * approval.
   *
   * AI-895: one batch. The Up next lane is read once per project for the ranks, and the build
   * queue wakes once per project at the end, not after each ticket (each wake reads every
   * project and the project's lanes).
   */
  async sendOn(made: readonly Ticket[], actor: EventActor): Promise<void> {
    const lastRank = new Map<string, string>();
    // Projects to wake once at the end. A made ticket already in Ready or Up next counts too: a
    // retry after a failed batch must still wake for the tickets the first run moved.
    const wake = new Set<string>();
    try {
      for (const t of made) {
        if (t.type === "epic") continue;
        const now = await this.tracker.getTicket(t.projectId, t.id);
        if (!now || now.archived) continue;
        if (now.stage === "ready" || (now.stage === "backlog" && now.upNextRank !== null)) {
          wake.add(now.projectId);
          continue;
        }
        if (now.stage !== "backlog") continue;
        if (checkDor(now, await this.openQuestionCount(now.id)).met) {
          await this.writeMove(now, "ready", actor, false, null, false, undefined, false);
        } else {
          const rank = rankBetween(
            lastRank.get(now.projectId) ?? (await this.endOfUpNextRank(now.projectId)),
            null,
          );
          await this.enterUpNext(now, rank, actor);
          lastRank.set(now.projectId, rank);
        }
        wake.add(now.projectId);
      }
    } finally {
      // Wake even when a later move throws, so the tickets already moved aren't left waiting.
      for (const projectId of wake) await this.dispatchNext?.(projectId);
    }
  }

  /**
   * The last Up next rank in the project, or null when the lane is empty. Reads only the Up next
   * lane, not all of Ideas (AI-895).
   */
  private async endOfUpNextRank(projectId: string): Promise<string | null> {
    const ranks = (await this.tracker.listTickets(projectId, { upNext: true }))
      .flatMap((t) => t.upNextRank ?? [])
      .sort(compareRanks);
    return ranks.at(-1) ?? null;
  }

  /**
   * Andy turns one of refine's assumptions into a question (ADR-0075). A Ready ticket goes back
   * to Up next, so it can't be built around the open question; once a build has started, it's too
   * late. Promoted questions don't count against the daily cap: Andy is spending his own time.
   */
  async promoteAssumption(
    projectId: string,
    ticketId: string,
    assumptionId: string,
    actor: EventActor,
  ): Promise<Question> {
    requireCan(actor, "promote_assumption", projectId);
    const ticket = await this.require(projectId, ticketId);
    const assumption = ticket.refineAssumptions.find((a) => a.id === assumptionId);
    if (!assumption) throw notFound("assumption", assumptionId);
    if (assumption.status !== "assumed") {
      throw new DomainError("not_promotable", `that assumption is already ${assumption.status}`);
    }
    if (ticket.stage !== "backlog" && ticket.stage !== "ready") {
      throw new DomainError("not_promotable", `${ticket.key} is already ${ticket.stage}`);
    }
    const open = await this.openQuestionCount(ticketId);
    if (open >= MAX_OPEN_QUESTIONS_PER_TICKET) {
      throw new DomainError("not_promotable", `${ticket.key} has ${open} open questions`, [
        "answer one first",
      ]);
    }
    const question = await this.tracker.askQuestion(
      projectId,
      ticketId,
      assumptionQuestion(assumption),
      actor,
    );
    try {
      await this.tracker.updateTicket(
        projectId,
        ticketId,
        {
          fields: {
            needsAttention: true,
            needsYouReason: questionsReason(this.now()),
            dorStatus: "not_met",
            refineAssumptions: ticket.refineAssumptions.map((a) =>
              a.id === assumptionId ? { ...a, status: "promoted", questionId: question.id } : a,
            ),
            ...(ticket.upNextRank === null
              ? { upNextRank: await this.endOfUpNext(projectId) }
              : {}),
          },
          ...(ticket.stage === "ready"
            ? { stage: { to: "backlog" as const, forced: false, reason: "Assumption promoted" } }
            : {}),
          ifUpdatedAt: ticket.updatedAt,
        },
        "system",
      );
    } catch (err) {
      await this.tracker.withdrawQuestion(question.id, "system");
      throw err;
    }
    return question;
  }

  /**
   * Andy lets a held gap (AI-75, ADR-0087) stand as an assumption, which releases the ticket to
   * the Ready checklist check: with nothing else missing it goes to Ready, as an answer does.
   * Only a held gap needs this; any other assumption already stands.
   */
  async acceptAssumption(
    projectId: string,
    ticketId: string,
    assumptionId: string,
    actor: EventActor,
  ): Promise<Ticket> {
    requireCan(actor, "accept_assumption", projectId);
    const ticket = await this.require(projectId, ticketId);
    const assumption = ticket.refineAssumptions.find((a) => a.id === assumptionId);
    if (!assumption) throw notFound("assumption", assumptionId);
    if (!isHeld(assumption)) {
      throw new DomainError("not_acceptable", "only a held gap waits to be accepted", [
        `that assumption is ${assumption.status}${assumption.demotedBy ? "" : " and not held by a cap"}`,
      ]);
    }
    if (ticket.stage !== "backlog") {
      throw new DomainError("not_acceptable", `${ticket.key} is already ${ticket.stage}`);
    }
    const refineAssumptions = ticket.refineAssumptions.map((a) =>
      a.id === assumptionId ? { ...a, status: "accepted" as const } : a,
    );
    const open = await this.openQuestionCount(ticketId);
    const dor = checkDor({ ...ticket, refineAssumptions }, open);
    const met = dor.met;
    // An answered gap still needs its re-refine: clear the flag so the dispatcher runs it.
    const gapWaiting = refineAssumptions.some((a) => a.status === "answered");
    const fieldsMissing = open === 0 && !met && !gapWaiting;
    const accepted = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          refineAssumptions,
          dorStatus: met ? "met" : "not_met",
          ...(fieldsMissing
            ? {
                needsAttention: true,
                needsYouReason: systemReasonOf(
                  "not_ready",
                  `The held question is accepted, but the Ready checklist still misses: ${dor.missing.join(", ")}.`,
                  this.now(),
                ),
              }
            : questionsFlag(open > 0, this.now())),
        },
        ifUpdatedAt: ticket.updatedAt,
      },
      actor,
    );
    log("INFO", "held gap accepted", { ticket: ticket.key, assumptionId });
    const next = met && !gapWaiting ? "promote" : fieldsMissing ? "repair" : "dispatch";
    await this.afterAccept(accepted, next, open, actor);
    return this.require(projectId, ticketId);
  }

  /**
   * What follows an accepted held gap: Ready when nothing is missing; else the repair refine for
   * the missing fields (AI-1024), whose start clears the flag; else the dispatcher's next run.
   */
  private async afterAccept(
    ticket: Ticket,
    next: "promote" | "repair" | "dispatch",
    open: number,
    actor: EventActor,
  ): Promise<void> {
    const upNext = ticket.upNextRank !== null;
    if (next === "promote" && upNext) return void (await this.promote(ticket));
    if (next === "repair" && upNext && this.heldAccepted) {
      // AI-1088: the refine starts through GitHub, so it runs after the accept answered.
      if (await this.queueHeldAccept(ticket)) return;
      // Not started (held questions left, refined once, a cap): the flag stays, naming the gaps.
      if (await this.heldAccepted(ticket.projectId, ticket.id, actor)) return;
      log("INFO", "no repair refine after accept", { ticket: ticket.key });
    }
    if (open === 0) await this.dispatchNext?.(ticket.projectId);
  }

  /**
   * Queues the repair refine `finishHeldAccept` starts; false when it must run inline. The check
   * names only the ticket: the actor is read back from the accept's stored event, never carried in
   * the request (packages/contracts/AGENTS.md).
   */
  private async queueHeldAccept(ticket: Ticket): Promise<boolean> {
    return queuedSoon(this.followUps, {
      kind: "held_accept",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      at: dispatchCheckAt(this.now()),
    });
  }

  /**
   * AI-1088: the queued part of a held accept: the repair refine as the accepting actor's own Do
   * all; when it doesn't start, the dispatcher's next run once no question is open, as the inline
   * accept does. The actor is the one on the ticket's latest held accept event; with none, nothing
   * starts.
   */
  async finishHeldAccept(
    projectId: string,
    ticketId: string,
  ): Promise<"started" | "dispatched" | "not_started"> {
    const actor = await this.heldAcceptActor(projectId, ticketId);
    if (!actor) {
      log("INFO", "no held accept to finish", { projectId, ticketId });
      return "not_started";
    }
    if (this.heldAccepted && (await this.heldAccepted(projectId, ticketId, actor))) {
      return "started";
    }
    log("INFO", "no repair refine after accept", { projectId, ticketId });
    if ((await this.openQuestionCount(ticketId)) > 0) return "not_started";
    await this.dispatchNext?.(projectId);
    return "dispatched";
  }

  /** Who made the ticket's latest held accept: the newest edit that accepted an assumption. */
  private async heldAcceptActor(projectId: string, ticketId: string): Promise<EventActor | null> {
    const events = await this.tracker.listEvents(projectId, ticketId);
    const accept = events
      .filter((e) => e.kind === "fields_changed" && acceptsAssumption(e.data))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    return accept?.actor ?? null;
  }

  /** The MCP form of `promoteAssumption`. */
  async promoteAssumptionByKey(key: string, assumptionId: string, actor: EventActor) {
    const ticket = await this.findByKey(key);
    return this.promoteAssumption(ticket.projectId, ticket.id, assumptionId, actor);
  }

  async update(
    projectId: string,
    ticketId: string,
    fields: EditableFields,
    actor: EventActor,
    ifUpdatedAt?: string,
  ): Promise<Ticket> {
    const current = await this.require(projectId, ticketId);
    requireOwnerEdits(current, fields, actor);
    await this.checkMergeModeOverride(projectId, fields.overrides?.mergeMode);
    if (fields.parentId && fields.parentId !== current.parentId) {
      const chain = await parentChain(this.tracker, projectId, fields.parentId);
      const problem = parentProblem(current, fields.parentId, chain);
      if (problem) throw new DomainError("invalid_reference", problem);
    }
    if (fields.blockedBy) {
      fields = { ...fields, blockedBy: await this.checkedBlockers(current, fields.blockedBy) };
    }
    if (fields.sourceTicketId) {
      const sourceTicketId = await this.sourceIdOf(projectId, fields.sourceTicketId, current.id);
      fields = { ...fields, sourceTicketId };
    }
    const merged = { ...current, ...stripUndefined(fields) };
    const badOutcome = outcomeProblem(merged) ?? needsCheckProblem(merged);
    if (badOutcome) throw new DomainError("invalid_field", badOutcome);
    const dor = checkDor(merged, await this.openQuestionCount(ticketId));
    const updated = await this.tracker.updateTicket(
      projectId,
      ticketId,
      { fields: { ...fields, dorStatus: dor.met ? "met" : "not_met" }, ifUpdatedAt },
      actor,
    );
    // AI-116: an epic's overrides cascade, so an edit may free its Ready children to build.
    if (current.type === "epic" && fields.overrides !== undefined) {
      await this.dispatchNext?.(projectId);
    }
    return updated;
  }

  /**
   * The blockers to store, as keys of tickets in any project (AI-96). A new entry must name a
   * ticket (`not_found` otherwise) and mustn't close a cycle; an entry already on the ticket stays
   * even if its ticket is gone, so it can still be removed.
   */
  private async checkedBlockers(ticket: Ticket, blockedBy: readonly string[]): Promise<string[]> {
    const added = blockedBy.filter((ref) => !ticket.blockedBy.includes(ref));
    // The existing entries are read too (not checked), so old id entries come back as keys.
    const byRef = await blockerChain(this.tracker, ticket, blockedBy);
    const missing = added.find((ref) => !byRef.has(ref));
    if (missing) throw notFound("ticket", missing);
    const problem = blockerProblem(ticket, blockedBy, byRef);
    if (problem) throw new DomainError("invalid_reference", problem);
    return blockerKeys(blockedBy, byRef);
  }

  /**
   * AI-1088: what follows a ticket reaching Done or Cancelled (the closed hook, other projects'
   * dependents) reads every project, so it runs on the queue after the move answered
   * (`finishClosed`); inline with no queue or when queueing fails. Never throws.
   */
  private async afterClosed(ticket: Ticket, ownDispatched: boolean): Promise<void> {
    if (!this.ticketClosed && !this.dispatchNext) return;
    const queued = await queuedSoon(this.followUps, {
      kind: "ticket_closed",
      projectId: ticket.projectId,
      ticketId: ticket.id,
      wakeOwn: !ownDispatched,
      at: dispatchCheckAt(this.now()),
    });
    if (!queued) await this.closedNow(ticket, ownDispatched);
  }

  private async closedNow(ticket: Ticket, ownDispatched: boolean): Promise<void> {
    if (ticket.stage === "done") await this.wakeDependents(ticket, ownDispatched);
    else await this.closedHook(ticket);
  }

  /**
   * AI-1088: the queued part of a move to Done or a cancel, read from the ticket as stored now: a
   * ticket reopened since is left alone. The follow-ups log their own failures; a failed ticket
   * read throws, so the queue delivers it again.
   */
  async finishClosed(
    projectId: string,
    ticketId: string,
    wakeOwn: boolean,
  ): Promise<"done" | "cancelled" | "open" | "not_found"> {
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) return "not_found";
    if (ticket.stage !== "done" && ticket.stage !== "cancelled") return "open";
    await this.closedNow(ticket, !wakeOwn);
    return ticket.stage;
  }

  /**
   * A ticket reached Done: wakes each project with a Ready ticket it blocks, so its dispatcher
   * can start the ticket once this was the last blocker (AI-96). Its own project is skipped when
   * the caller already dispatched it (`ownDispatched`); a merged PR's Done must still wake it
   * (AI-679). The dispatcher re-checks every blocker. Never throws: the move stands either way.
   */
  private async wakeDependents(done: Ticket, ownDispatched: boolean): Promise<void> {
    // AI-654 (ADR-0237): a platform fix reaching Done restarts the builds waiting on it first,
    // so the dispatch below finds them running.
    await this.closedHook(done);
    if (!this.dispatchNext) return;
    try {
      for (const project of await this.tracker.listProjects()) {
        if (ownDispatched && project.id === done.projectId) continue;
        const ready = await this.tracker.listTickets(project.id, { stage: "ready" });
        if (ready.some((t) => !t.archived && t.blockedBy.includes(done.key))) {
          log("INFO", "blocker done, waking dependent project", {
            ticket: done.key,
            projectId: project.id,
          });
          await this.dispatchNext(project.id);
        }
      }
    } catch (err) {
      log("ERROR", "waking dependent projects failed", { ticket: done.key, error: String(err) });
    }
  }

  /** Who does the ticket's work (ADR-0082). */
  async worker(projectId: string, ticketId: string): Promise<WorkerView> {
    const [ticket, project] = await Promise.all([
      this.require(projectId, ticketId),
      this.requireProject(projectId),
    ]);
    return workerView(ticket, project, await this.epicFor(ticket));
  }

  /** ADR-0124: a ticket or epic may set a stricter merge mode than its project, never looser. */
  private async checkMergeModeOverride(projectId: string, mode: MergeMode | undefined) {
    if (mode) requireOverrideNotLooser(mode, await this.requireProject(projectId));
  }

  /** Its build worker, tier and route, and which layer set each (AI-282: M9). Read-only. */
  async routing(projectId: string, ticketId: string): Promise<TicketRouting> {
    const [ticket, project] = await Promise.all([
      this.require(projectId, ticketId),
      this.requireProject(projectId),
    ]);
    return this.routingFor(ticket, project);
  }

  private async routingFor(ticket: Ticket, project: Project): Promise<TicketRouting> {
    const [epic, global, projectConfig] = await Promise.all([
      this.epicFor(ticket),
      this.routingStore ? this.routingStore.getGlobal() : DEFAULT_ROUTING,
      this.routingStore ? this.routingStore.getProject(project.id) : null,
    ]);
    return routeLayers({ ticket, epic, project, global, projectConfig });
  }

  /** The ticket's epic when its overrides cascade (AI-116); one read when it has a parent. */
  private async epicFor(ticket: Ticket): Promise<Ticket | null> {
    if (!ticket.parentId) return null;
    return cascadesFrom(await this.tracker.getTicket(ticket.projectId, ticket.parentId));
  }

  /** The resolved worker of each ticket, by id; reads each project once. */
  async workersFor(tickets: Ticket[]): Promise<Map<string, Worker>> {
    const ids = [...new Set(tickets.map((t) => t.projectId))];
    const projects = new Map(
      await Promise.all(ids.map(async (id) => [id, await this.requireProject(id)] as const)),
    );
    // AI-116: a child takes its epic's pick, so read parents the list doesn't hold (once each).
    const listed = new Set(tickets.map((t) => t.id));
    const missing = [
      ...new Map(
        tickets
          .filter((t) => t.parentId && !listed.has(t.parentId))
          .map((t) => [t.parentId!, t.projectId] as const),
      ),
    ];
    const parents = await Promise.all(missing.map(([id, p]) => this.tracker.getTicket(p, id)));
    const pool = [...tickets, ...parents.filter((p): p is Ticket => p !== null)];
    return new Map(
      tickets.map((t) => [
        t.id,
        resolveWorker(withEpicOverrides(t, epicOf(t, pool)), projects.get(t.projectId)!),
      ]),
    );
  }

  /**
   * Stores the ticket's own pick, or clears it (null). A switch to an agent may free the ticket
   * for the dispatcher. A run already in flight is left alone (out of scope, ADR-0082).
   */
  async setWorker(
    projectId: string,
    ticketId: string,
    worker: WorkerChoice | null,
    actor: EventActor,
  ): Promise<WorkerView> {
    requireCan(actor, "set_worker", projectId);
    const [ticket, project] = await Promise.all([
      this.require(projectId, ticketId),
      this.requireProject(projectId),
    ]);
    const overrides = { ...ticket.overrides };
    // A harness pin (e.g. `claude-code`) already is an agent: picking "agent" must not erase which one.
    const pinned = worker === "agent" && workerView(ticket, project).override === "agent";
    if (!pinned) {
      delete overrides.assignee;
      if (worker) overrides.assignee = worker;
    }
    // AI-1192: Andy's pick of the agent answers the session route's note: clear its flag.
    const frees = worker === "agent" && isOwner(actor) && isSessionRouteFlag(ticket);
    const updated = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: { overrides, ...(frees ? { needsAttention: false, needsYouReason: null } : {}) },
        ifUpdatedAt: ticket.updatedAt,
      },
      actor,
    );
    const epic = await this.epicFor(updated);
    if (isDispatchable(updated, project, epic)) await this.dispatchNext?.(projectId);
    const view = workerView(updated, project, epic);
    if (!frees) return view;
    // Something else may still stop the build: say what, in the answer and on the ticket.
    const skip = readySkip(updated, epic ? [epic] : [], project);
    if (!skip) return view;
    const blocked = readySkipText(skip, updated, project);
    await this.tracker.addComment(projectId, ticketId, `Build still waits: ${blocked}`, "system");
    return { ...view, blocked };
  }

  /** Re-parents by key: `parent` is an epic's key in the same project, or null for none. */
  async reparentByKey(key: string, parent: string | null, actor: EventActor): Promise<Ticket> {
    const ticket = await this.findByKey(key);
    let parentId: string | null = null;
    if (parent !== null) {
      const found = await this.tracker.getTicketByKey(ticket.projectId, parent);
      if (!found) throw new DomainError("invalid_reference", `${parent} is not in this project`);
      parentId = found.id;
    }
    return this.update(ticket.projectId, ticket.id, { parentId }, actor, ticket.updatedAt);
  }

  /** Places a ticket next to another in its lane; order is priority (ADR-0058). */
  async reorderByKey(key: string, anchor: ReorderAnchor, actor: EventActor): Promise<Ticket> {
    const ticket = await this.findByKey(key);
    // Only the ticket's own lane (AI-222); a lane never holds archived tickets outside Done. A
    // top-level epic's lane is its milestone's epics, in any stage (AI-405), so it reads them all.
    const topLevelEpic = ticket.type === "epic" && ticket.parentId === null;
    const lane = await this.tracker.listTickets(
      ticket.projectId,
      topLevelEpic ? undefined : { stage: ticket.stage },
    );
    const placed = reorderRank(ticket, anchor, lane);
    if (typeof placed === "string") throw new DomainError("invalid_reference", placed);
    return placed.lane === "up_next"
      ? this.setUpNext(ticket.projectId, ticket.id, { upNext: true, rank: placed.rank }, actor)
      : this.update(ticket.projectId, ticket.id, { rank: placed.rank }, actor, ticket.updatedAt);
  }

  async readiness(projectId: string, ticketId: string): Promise<DorResult> {
    const ticket = await this.require(projectId, ticketId);
    return checkDor(ticket, await this.openQuestionCount(ticketId));
  }

  async move(
    projectId: string,
    ticketId: string,
    to: Stage,
    actor: EventActor,
    { force = false, reason = null, fixQueued = false, verification }: MoveOptions = {},
  ): Promise<Ticket> {
    const ticket = await this.require(projectId, ticketId);
    if (to === "cancelled") {
      throw new DomainError("invalid_transition", "cancel the ticket instead of moving it");
    }
    if (ticket.type === "epic") checkEpicMove(ticket, to, actor, force);
    if (ticket.stage === "cancelled") requireCan(actor, "reopen_ticket", projectId);
    if (force) {
      // ADR-0057: the reason is optional; `forced: true` in history is the audit trail.
      requireCan(actor, "force_move", projectId);
    } else {
      if (!canTransition(ticket.stage, to)) {
        throw new DomainError("invalid_transition", `can't move from ${ticket.stage} to ${to}`);
      }
      // ADR-0114: only projects that deploy verify; Andy can still force it.
      if (to === "verifying" && (await this.requireProject(projectId)).deployKind === "none") {
        throw new DomainError(
          "invalid_transition",
          `${ticket.key}'s project doesn't deploy, so it has no Post-deploy check step`,
        );
      }
      if (ticket.stage === "ready" && to === "in_progress" && actor !== "system") {
        await this.refuseAgentStart(ticket, projectId);
      }
      if (ticket.stage === "backlog" && to === "ready") {
        const dor = checkDor(ticket, await this.openQuestionCount(ticketId));
        if (!dor.met) {
          throw new DomainError("dor_not_met", "Ready checklist not met", dor.missing);
        }
      }
    }
    return this.writeMove(
      ticket,
      to,
      actor,
      force,
      reason,
      fixQueued && actor === "system",
      actor === "system" && to === "done" ? verification : undefined,
    );
  }

  /**
   * AI-679: an agent's ticket enters In progress only when its build starts (the run does that
   * move), so a hand move there would leave it with no task and out of the build queue.
   * Andy's own tickets move by hand as before; forcing still works.
   */
  private async refuseAgentStart(ticket: Ticket, projectId: string): Promise<void> {
    const project = await this.requireProject(projectId);
    if (!isDispatchable(ticket, project, await this.epicFor(ticket))) return;
    throw new DomainError(
      "invalid_transition",
      `${ticket.key} is an agent's ticket: its build moves it to In progress when it starts. ` +
        "Leave it in Ready (auto-build starts it in queue order), or use Start build task on the ticket to start it now",
    );
  }

  /** Writes a checked stage move and runs what follows it (unarchive, reopen, dispatch, wake). */
  private async writeMove(
    ticket: Ticket,
    to: Stage,
    actor: EventActor,
    force: boolean,
    reason: string | null,
    fixQueued = false,
    verification?: TicketVerification,
    /** False: the caller wakes the build queue once for a batch (`sendOn`, AI-895). */
    wake = true,
  ): Promise<Ticket> {
    const { projectId, id: ticketId } = ticket;
    // Only Done or Cancelled tickets stay archived, so moving out of them unarchives.
    const unarchive = ticket.archived && !ARCHIVABLE_STAGES.includes(to);
    // A question that slipped in while the ticket was being cancelled is withdrawn on reopen,
    // before the stage changes, so a failure leaves the ticket cancelled (hidden) and retryable.
    const reopen = ticket.stage === "cancelled";
    if (reopen) await this.withdrawOpenQuestions(ticketId, actor);
    // ADR-0114: a ticket sent back from Verifying (failed verification) needs Andy, unless a
    // fix build is queued for it (AI-458, ADR-0184).
    const failedVerify = ticket.stage === "verifying" && to === "in_progress" && !fixQueued;
    const moved = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          ...(unarchive ? { archived: false } : {}),
          ...(reopen ? { needsAttention: false } : {}),
          ...(verification ? { verification } : {}),
          ...(failedVerify
            ? {
                needsAttention: true,
                needsYouReason: systemReasonOf(
                  "verify_failed",
                  reason?.trim() || "Sent back from Post-deploy check.",
                  this.now(),
                ),
              }
            : {}),
        },
        stage: { to, forced: force, reason: reason?.trim() || null },
        ifUpdatedAt: ticket.updatedAt,
      },
      actor,
    );
    // A ticket reaching Ready may be the next build (ADR-0063); a PR that stopped waiting frees
    // room under the cap on PRs waiting for Andy (ADR-0079).
    const dispatched = to === "ready" || ticket.stage === "ready_for_review";
    if (dispatched && wake) await this.dispatchNext?.(projectId);
    if (to === "done") await this.afterClosed(moved, dispatched);
    if (to === "verifying" || to === "ready_for_review") await this.enteredVerifying?.(moved);
    return moved;
  }

  /**
   * Andy cancels a ticket from any stage. Its runs in flight are cancelled first; if that fails,
   * the stage doesn't change. Its open questions are withdrawn (kept in history) and Needs-you is
   * cleared; reopening doesn't bring them back. The reason, if given, goes in the stage event.
   */
  async cancel(
    projectId: string,
    ticketId: string,
    actor: EventActor,
    reason: string | null = null,
  ): Promise<Ticket> {
    requireCan(actor, "cancel_ticket", projectId);
    const ticket = await this.require(projectId, ticketId);
    if (ticket.stage === "cancelled") {
      throw new DomainError("invalid_transition", `${ticket.key} is already cancelled`);
    }
    const cancelled = (await this.runs?.cancelForTicket(projectId, ticketId)) ?? [];
    // Stage first, questions after: if withdrawing fails partway, the ticket is still cancelled
    // and `needsAttention()` already skips cancelled tickets. No `ifUpdatedAt`: cancel is valid from
    // any stage, so a write since the read (e.g. a run's report) mustn't fail it after the runs
    // are already stopped.
    const updated = await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: { needsAttention: false },
        stage: { to: "cancelled", forced: false, reason: reason?.trim() || null },
      },
      actor,
    );
    await this.withdrawOpenQuestions(ticketId, actor);
    await this.reportCancelledRuns(projectId, ticketId, cancelled, "with the ticket");
    await this.afterClosed(updated, true);
    await this.releaseDependents(updated);
    return updated;
  }

  /**
   * AI-1092: a cancelled ticket never finishes, so it leaves the `blockedBy` of every ticket in its
   * project, each with a comment naming it, and the queue runs again. Never throws: the cancel stands.
   */
  private async releaseDependents(cancelled: Ticket): Promise<void> {
    let released = false;
    try {
      const all = await this.tracker.listTickets(cancelled.projectId, {});
      const drop = (ref: string) => ref === cancelled.key || ref === cancelled.id;
      for (const t of all) {
        if (t.id === cancelled.id || t.stage === "done" || t.stage === "cancelled") continue;
        if (!t.blockedBy.some(drop)) continue;
        try {
          await this.tracker.updateTicket(
            t.projectId,
            t.id,
            { fields: { blockedBy: t.blockedBy.filter((ref) => !drop(ref)) } },
            "system",
          );
          released = true;
          await this.tracker.addComment(
            t.projectId,
            t.id,
            `Removed ${cancelled.key} from Blocked by: it was cancelled, so it can't finish.`,
            "system",
          );
        } catch (err) {
          log("ERROR", "releasing a cancelled blocker failed", {
            ticket: cancelled.key,
            dependent: t.key,
            error: String(err),
          });
        }
      }
    } catch (err) {
      log("ERROR", "releasing a cancelled blocker failed", {
        ticket: cancelled.key,
        error: String(err),
      });
    }
    if (released) {
      try {
        await this.dispatchNext?.(cancelled.projectId);
      } catch (err) {
        log("ERROR", "releasing a cancelled blocker failed", {
          ticket: cancelled.key,
          error: String(err),
        });
      }
    }
  }

  /** A comment per cancelled run; a cancelled run frees the run slot, so the next refine starts. */
  private async reportCancelledRuns(
    projectId: string,
    ticketId: string,
    cancelled: Run[],
    why: string,
  ): Promise<void> {
    for (const run of cancelled) {
      await this.tracker.addComment(
        projectId,
        ticketId,
        `Cancelled the ${run.step} task ${run.links.executorRun ?? run.id} ${why}.`,
        "system",
      );
    }
    // A cancelled run frees the project's run slot: the next waiting run can start.
    if (cancelled.length > 0) await this.dispatchNext?.(projectId);
  }

  /** Andy archives (hides) a Done or Cancelled ticket, or unarchives any ticket. */
  async archive(
    projectId: string,
    ticketId: string,
    archived: boolean,
    actor: EventActor,
  ): Promise<Ticket> {
    requireCan(actor, "archive_ticket", projectId);
    const ticket = await this.require(projectId, ticketId);
    if (archived && !ARCHIVABLE_STAGES.includes(ticket.stage)) {
      throw new DomainError(
        "invalid_transition",
        `only Done or Cancelled tickets can be archived; ${ticket.key} is ${ticket.stage}`,
      );
    }
    return this.tracker.updateTicket(
      projectId,
      ticketId,
      { fields: { archived }, ifUpdatedAt: ticket.updatedAt },
      actor,
    );
  }

  /**
   * An `epic_sync` flag's button (AI-865): the epic's stage recomputed from its tickets, with the
   * sync's retries, and the flag cleared. Throws when the sync still fails; the flag stays.
   */
  async recomputeEpicStage(
    projectId: string,
    ticketId: string,
    actor: EventActor,
  ): Promise<Ticket> {
    requireCan(actor, "recompute_epic_stage", projectId);
    await this.require(projectId, ticketId);
    return recomputeEpicStage(this.tracker, projectId, ticketId, actor);
  }

  /**
   * ADR-0067: the named system move for a same-repo PR into the default branch. It walks the
   * ticket forward one step at a time as "system", unforced, with the PR link as the reason, and
   * skips only the Ready checklist (the work exists). Epics, archived and Cancelled tickets
   * never move. A write that lands mid-walk (`conflict`) re-reads the ticket and carries on from
   * where it is, a few times at most: the delivery is recorded once, so nothing retries it later.
   * Reaching Done stops the ticket's runs, withdraws open questions and clears Needs-you, as
   * cancel does. Returns the stages moved through.
   */
  async followPullRequest(
    projectId: string,
    ticketId: string,
    to: PullRequestTarget,
    reason: string,
  ): Promise<Stage[]> {
    const moved: Stage[] = [];
    let ticket = await this.require(projectId, ticketId);
    const wasWaiting = ticket.stage === "ready_for_review";
    for (let conflicts = 0; ;) {
      if (ticket.type === "epic" || ticket.archived) break;
      const next = pullRequestPath(ticket.stage, to)[0];
      if (!next) break;
      try {
        ticket = await this.tracker.updateTicket(
          projectId,
          ticketId,
          { stage: { to: next, forced: false, reason }, ifUpdatedAt: ticket.updatedAt },
          "system",
        );
        moved.push(next);
      } catch (err) {
        const conflict = err instanceof WorkTrackerError && err.code === "conflict";
        if (!conflict || ++conflicts > PULL_REQUEST_CONFLICT_RETRIES) throw err;
        ticket = await this.require(projectId, ticketId);
      }
    }
    const done = to === "done" && moved.includes("done");
    if (done) await this.completeByPullRequest(ticket);
    if (moved.at(-1) === "verifying") {
      // The merged PR's runs (sync, review) have nothing left to do; questions and Needs-you stay.
      const runs = (await this.runs?.cancelForTicket(projectId, ticketId)) ?? [];
      await this.reportCancelledRuns(projectId, ticketId, runs, "when its PR merged");
      await this.enteredVerifying?.(ticket);
    }
    // AI-679: as `move`, a PR that stopped waiting frees room under the PRs-waiting cap and its
    // run slots (cancelled above), and a Done ticket may free its own project's Ready tickets.
    // The moves are written, so a failed dispatch is logged, never thrown into the PR event.
    const dispatched = wasWaiting && moved.length > 0;
    if (dispatched) {
      await this.dispatchNext?.(projectId).catch((err: unknown) =>
        log("ERROR", "dispatch after a merged PR failed", {
          ticket: ticket.key,
          error: String(err),
        }),
      );
    }
    if (done) await this.afterClosed(ticket, dispatched);
    return moved;
  }

  /** After a merge reached Done: what cancel does to runs, questions and Needs-you. */
  private async completeByPullRequest(ticket: Ticket): Promise<void> {
    const runs = (await this.runs?.cancelForTicket(ticket.projectId, ticket.id)) ?? [];
    await this.withdrawOpenQuestions(ticket.id, "system");
    await this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      { fields: { needsAttention: false } },
      "system",
    );
    await this.reportCancelledRuns(ticket.projectId, ticket.id, runs, "when its PR merged");
  }

  /**
   * A session's move by ticket key (the MCP `move_ticket` tool), never forced: one step forward,
   * or back to any earlier stage (ADR-0163; out of Verifying only to In progress). Any move into
   * Ready checks the Ready checklist. Only Andy moves a ticket out of Done or Cancelled, and a
   * backward move waits while an agent task or an open PR is on the ticket, so neither is orphaned. It takes no Up next option: a ticket moved
   * back to Backlog lands in Ideas, because the tracker clears `upNextRank` when it leaves Backlog.
   */
  async moveBySession(key: string, to: Stage, actor: EventActor): Promise<Ticket> {
    const ticket = await this.findByKey(key);
    // ADR-0164: backward moves skip `move`, so the epic rule is checked here too.
    if (ticket.type === "epic") checkEpicMove(ticket, to, actor);
    else if (ticket.stage === "in_progress" && (to === "ready_for_review" || to === "done")) {
      return this.finishWithoutPr(ticket, to, actor);
    }
    if (isForwardMove(ticket.stage, to)) return this.move(ticket.projectId, ticket.id, to, actor);
    if (to === ticket.stage) {
      throw new DomainError("invalid_transition", `${key} is already in ${to}`);
    }
    if (to === "cancelled") {
      throw new DomainError("invalid_transition", `use cancel_ticket to cancel ${key}`);
    }
    if (ticket.stage === "done" || ticket.stage === "cancelled") {
      throw new DomainError(
        "invalid_transition",
        `can't move ${key} out of ${ticket.stage}: only Andy can, in the web app`,
      );
    }
    if (!isBackwardMove(ticket.stage, to)) {
      throw new DomainError(
        "invalid_transition",
        ticket.stage === "verifying"
          ? `can't move ${key} from Post-deploy check to ${to}: it can only go back to in_progress`
          : `can't move ${key} from ${ticket.stage} to ${to}: forward is one step at a time`,
      );
    }
    await this.refuseIfInFlight(ticket);
    // Ready is what the build dispatcher picks from (ADR-0063), so a move back into it needs the
    // Ready checklist just as the forward move does.
    if (to === "ready") {
      const dor = checkDor(ticket, await this.openQuestionCount(ticket.id));
      if (!dor.met) throw new DomainError("dor_not_met", "Ready checklist not met", dor.missing);
    }
    return this.writeMove(ticket, to, actor, false, null);
  }

  /**
   * AI-1012 (ADR-0351): Ready for review waits on a PR, so a session may move a ticket in only
   * while it has an open PR (a PR's own open moves it anyway). A ticket finished without one (a
   * spike answered in a thread, a review, a hand step) goes from In progress straight to Done,
   * through Ready for review, once no agent task is on it; never parked where nothing moves it.
   */
  private async finishWithoutPr(ticket: Ticket, to: Stage, actor: EventActor): Promise<Ticket> {
    const pr = await this.tracker.getLatestPullRequest(ticket.projectId, ticket.id);
    const open = pr?.state === "open";
    if (to === "ready_for_review") {
      if (open) return this.move(ticket.projectId, ticket.id, to, actor);
      throw new DomainError(
        "invalid_transition",
        `${ticket.key} has no open PR, so In review would wait on nothing. Open its PR (that moves it), or, if the work is finished without one, comment what it found and the follow-up tickets, then move it to done`,
      );
    }
    if (open) {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} to done: PR #${pr.number} is open; its merge moves it`,
      );
    }
    const active = (await this.runs?.activeForTicket?.(ticket.projectId, ticket.id)) ?? [];
    if (active.length > 0) {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} to done: agent task ${active[0]?.id} is in flight`,
      );
    }
    const reviewed = await this.move(ticket.projectId, ticket.id, "ready_for_review", actor);
    return this.move(reviewed.projectId, reviewed.id, "done", actor);
  }

  /** Refuses a session's backward move while an agent task or an open PR is on the ticket. */
  private async refuseIfInFlight(ticket: Ticket): Promise<void> {
    const active = (await this.runs?.activeForTicket?.(ticket.projectId, ticket.id)) ?? [];
    if (active.length > 0) {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} back: agent task ${active[0]?.id} is in flight; wait for it or ask Andy to cancel it`,
      );
    }
    const pr = await this.tracker.getLatestPullRequest(ticket.projectId, ticket.id);
    if (pr?.state === "open") {
      throw new DomainError(
        "invalid_transition",
        `can't move ${ticket.key} back: PR #${pr.number} is open; close it first`,
      );
    }
  }

  /** Takes the ticket out of the Needs-you inbox unless a question is still open. */
  async unflag(projectId: string, ticketId: string, actor: EventActor): Promise<Ticket> {
    const open = await this.openQuestionCount(ticketId);
    return this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields:
          open > 0
            ? { needsAttention: true, needsYouReason: questionsReason(this.now()) }
            : { needsAttention: false },
      },
      actor,
    );
  }

  /**
   * Puts the ticket in the Needs-you inbox. The system and agents say why (ADR-0189): the cause
   * and a note that says what to do, stored beside the flag. The caller writes its own timeline
   * comment. A person may flag without one.
   */
  flag(projectId: string, ticketId: string, actor: EventActor, why?: FlagWhy): Promise<Ticket> {
    return this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          needsAttention: true,
          ...(why
            ? { needsYouReason: systemReasonOf(why.cause, why.note, this.now(), why.run) }
            : {}),
        },
      },
      actor,
    );
  }

  comment(projectId: string, ticketId: string, body: string, actor: EventActor) {
    return this.tracker.addComment(projectId, ticketId, body, actor);
  }

  history(projectId: string, ticketId: string): Promise<TicketEvent[]> {
    return this.tracker.listEvents(projectId, ticketId);
  }

  /** An open question flags the ticket Needs-you and blocks Ready. Cancelled tickets take none. */
  async ask(
    projectId: string,
    ticketId: string,
    input: NewQuestion,
    actor: EventActor,
  ): Promise<Question> {
    const ticket = await this.require(projectId, ticketId);
    if (ticket.stage === "cancelled") {
      throw new DomainError("invalid_transition", `${ticket.key} is cancelled; reopen it first`);
    }
    const question = await this.tracker.askQuestion(projectId, ticketId, input, actor);
    await this.tracker.updateTicket(
      projectId,
      ticketId,
      {
        fields: {
          needsAttention: true,
          needsYouReason: questionsReason(this.now()),
          dorStatus: "not_met",
        },
      },
      "system",
    );
    return question;
  }

  /**
   * Answering re-checks the Ready checklist and clears Needs-you when nothing is open. The
   * last answer on a Backlog ticket that now meets the DoR moves it to Ready (ARCHITECTURE §4.1:
   * exit is automatic), as "system", through the same checks as any move. When the DoR is still
   * unmet, the refine dispatcher may run refine again with the answers.
   */
  async answer(
    questionId: string,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
    opts: { siblings?: readonly string[] } = {},
  ): Promise<Question> {
    const asked = await this.tracker.getQuestion(questionId);
    requireCan(actor, "answer_question", asked?.projectId ?? null);
    // AI-1055: read before this answer lands, while the merged question is still open. Only the
    // siblings the caller was shown are answered, and only those the server's own rule merges:
    // one asked after the inbox was read stays open, and a request can't name other questions.
    const shown = new Set(opts.siblings ?? []);
    const siblings =
      shown.size > 0 && asked
        ? (await this.siblingQuestions(asked)).filter((q) => shown.has(q.id))
        : [];
    const question = await this.answerOne(questionId, answer, via, actor);
    for (const sibling of siblings) await this.answerSibling(sibling, answer, via, actor);
    return question;
  }

  /**
   * The open questions merged with `asked` (AI-1055, `mergeSiblingQuestions`): the same question
   * on sibling tickets of its epic, by the rule the inbox merges them with.
   */
  private async siblingQuestions(asked: Question): Promise<Question[]> {
    const open = await this.tracker.listQuestions({ projectId: asked.projectId, status: "open" });
    const key = questionMatchKey(asked);
    const matching = [
      asked,
      ...open.filter((q) => q.id !== asked.id && questionMatchKey(q) === key),
    ];
    if (matching.length < 2) return [];
    const tickets = new Map(
      (await this.projectTickets.list(asked.projectId)).map((t) => [t.id, t] as const),
    );
    // The answer's own question counts as open for the grouping, as the inbox showed it.
    const asShown = matching.map((q) =>
      q.id === asked.id ? { ...q, status: "open" as const } : q,
    );
    return siblingsOf(asked.id, mergeSiblingQuestions(asShown, tickets), asShown);
  }

  /**
   * Records a merged answer on one sibling question. The caller's access is checked on the
   * sibling's own project before the write; one answered or withdrawn meanwhile, or that fails,
   * is skipped and logged, so the rest are still answered.
   */
  private async answerSibling(
    sibling: Question,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
  ): Promise<void> {
    if (!can(actor, "answer_question", sibling.projectId)) {
      log("WARNING", "merged answer skipped: no access", { questionId: sibling.id });
      return;
    }
    try {
      await this.answerOne(sibling.id, answer, via, actor);
    } catch (err) {
      log("WARNING", "merged answer skipped", { questionId: sibling.id, error: String(err) });
    }
  }

  private async answerOne(
    questionId: string,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
  ): Promise<Question> {
    const question = await this.tracker.answerQuestion(questionId, answer, via, actor);
    const ticket = await this.require(question.projectId, question.ticketId);
    const open = await this.openQuestionCount(ticket.id);
    const dor = checkDor(ticket, open);
    const met = dor.met;
    // A promoted assumption's answer needs its own small re-refine before Ready (ADR-0075).
    const promotedGap = ticket.refineAssumptions.some((a) => a.questionId === question.id);
    // Only Up next goes to Ready on an answer: an Idea hasn't passed the gate. Any answered gap,
    // not just this one, still needs its re-refine first.
    const gapWaiting = promotedGap || ticket.refineAssumptions.some((a) => a.status === "answered");
    // A held gap waiting on a cap keeps the ticket in Needs-you (AI-75), unless a re-refine is
    // due: an answered gap, or the Ready checklist misses more than the held gaps.
    const held =
      heldGaps(ticket).length > 0 &&
      !gapWaiting &&
      checkDor({ ...ticket, refineAssumptions: [] }, open).met;
    await this.tracker.updateTicket(
      ticket.projectId,
      ticket.id,
      {
        fields: {
          // AI-1199: with no question open, held questions are the ask, as refine flags them
          // (`not_ready`), so the box lists them with Accept; `questions` would offer nothing.
          ...(open === 0 && held
            ? {
                needsAttention: true,
                needsYouReason: systemReasonOf(
                  "not_ready",
                  `The questions are answered, but the Ready checklist still misses: ${dor.missing.join(", ")}.`,
                  this.now(),
                ),
              }
            : questionsFlag(open > 0, this.now())),
          dorStatus: met ? "met" : "not_met",
          ...(promotedGap
            ? {
                refineAssumptions: ticket.refineAssumptions.map((a) =>
                  a.questionId === question.id
                    ? { ...a, status: "answered", answeredAt: question.answeredAt }
                    : a,
                ),
              }
            : {}),
        },
      },
      "system",
    );
    if (met && !gapWaiting && ticket.upNextRank !== null && ticket.stage === "backlog") {
      await this.promote(ticket);
    } else if (ticket.stage === "backlog") {
      // Refine waits for the last answer by itself; a freed slot may ask a held gap (AI-75).
      await this.dispatchNext?.(ticket.projectId);
    }
    await this.answered?.(question, actor);
    return question;
  }

  /**
   * Backlog → Ready by "system". `move` re-reads the ticket, re-checks the DoR and writes with
   * `ifUpdatedAt`, so an edit that lands meanwhile wins; the answer stands either way and Andy
   * can still move the ticket himself.
   */
  private async promote(ticket: Ticket): Promise<void> {
    try {
      await this.move(ticket.projectId, ticket.id, "ready", "system");
      log("INFO", "ticket moved to ready after its last answer", { ticket: ticket.key });
    } catch (err) {
      const conflict = err instanceof WorkTrackerError && err.code === "conflict";
      if (!conflict && !(err instanceof DomainError)) throw err;
      log("WARNING", "ticket not moved to ready after its last answer", {
        ticket: ticket.key,
        reason: err.message,
      });
    }
  }

  /**
   * The Needs-you inbox: open questions, their tickets and flagged tickets, across all projects. Archived and
   * cancelled tickets are left out, so a question that slips past a cancel never shows.
   * `waitingBehind` (AI-1051): per flagged ticket, the open tickets its `blockedBy` holds up, so
   * the inbox ranks its decisions by what they unblock.
   */
  async needsYou(): Promise<{
    questions: Question[];
    tickets: Ticket[];
    /** `WaitingBehind`, spelled out so callers' inferred types can name it. */
    waitingBehind: Record<string, { ticketId: string; projectId: string }[]>;
  }> {
    const projects = await this.tracker.listProjects();
    // Each project's tickets come from its snapshot (AI-319): flags, archives and cancels are
    // filtered in memory, so a call reads the changed tickets, not every archived one.
    const [questions, all] = await Promise.all([
      this.tracker.listQuestions({ status: "open" }),
      Promise.all(projects.map((p) => this.projectTickets.list(p.id))),
    ]);
    const tickets = all.flat();
    const hidden = new Set(
      tickets.filter((t) => t.archived || t.stage === "cancelled").map((t) => t.id),
    );
    const visible = questions.filter((q) => !hidden.has(q.ticketId));
    // A flag left on a finished ticket (AI-2) isn't waiting on anyone, unless a question is open
    // (the inbox lists those under Stale). A ticket with an open question comes back even without
    // its flag, so every card has its ticket and a Done one counts as stale (AI-347). AI-872: a
    // flag that only asks for Andy's merge is his To merge list's row, not a Needs-you one.
    // Only when that list really shows its PR (`listedToMerge`); a merge_hold is rare, so its
    // run read is too.
    // Only tickets the To merge list reads (its cap and archive filter), so none drops from both.
    const asked = new Set(visible.map((q) => q.ticketId));
    const holds = toMergeCandidates(tickets).checked.filter(
      (t) => !hidden.has(t.id) && !asked.has(t.id) && onlyToMerge(t),
    );
    const listed = new Set(
      (
        await Promise.all(holds.map(async (t) => ((await this.listedToMerge(t)) ? t.id : null)))
      ).filter((id): id is string => id !== null),
    );
    const flagged = tickets.filter(
      (t) =>
        !hidden.has(t.id) &&
        (asked.has(t.id) || (t.needsAttention && t.stage !== "done" && !listed.has(t.id))),
    );
    // Every reader gets the inbox's order (AI-40).
    const { active, stale } = inboxCards({ questions: visible, tickets: flagged }, undefined, {
      fold: false,
    });
    return {
      // AI-1055: a merged question's siblings follow it, so every reader can merge them again.
      questions: [...active, ...stale].flatMap((c) =>
        c.questions.flatMap((q) => [q, ...(c.alsoAsked?.[q.id] ?? []).map((s) => s.question)]),
      ),
      tickets: flagged,
      waitingBehind: waitingBehind(
        tickets.filter((t) => !hidden.has(t.id)),
        flagged,
      ),
    };
  }

  /** "AI-42" → the ticket. A project's id is its key lowercased (WorkTracker contract). */
  async findByKey(key: string): Promise<Ticket> {
    if (!TicketKey.safeParse(key).success) throw notFound("ticket", key);
    const projectId = key.slice(0, key.lastIndexOf("-")).toLowerCase();
    const ticket = await this.tracker.getTicketByKey(projectId, key);
    if (!ticket) throw notFound("ticket", key);
    return ticket;
  }

  private async requireProject(projectId: string): Promise<Project> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    return project;
  }

  async status(key: string): Promise<TicketStatus> {
    const ticket = await this.findByKey(key);
    const [questions, events] = await Promise.all([
      this.tracker.listQuestions({ ticketId: ticket.id }),
      this.tracker.listEvents(ticket.projectId, ticket.id),
    ]);
    const open = questions.filter((q) => q.status === "open").length;
    const project = await this.requireProject(ticket.projectId);
    return {
      ticket,
      readiness: checkDor(ticket, open),
      questions,
      recentEvents: events.slice(-RECENT_EVENTS),
      worker: resolveWorker(ticket, project, await this.epicFor(ticket)),
      routing: await this.routingFor(ticket, project).catch((err: unknown) => {
        log("ERROR", "ticket routing unreadable", { ticket: ticket.key, error: String(err) });
        return null;
      }),
    };
  }

  /** `inbox`: the Needs-you inbox when the caller already read it (MCP `status`, AI-539). */
  async overview(read?: NeedsYou): Promise<Overview> {
    const [projects, inbox] = await Promise.all([
      this.tracker.listProjects(),
      read ?? this.needsYou(),
    ]);
    const counted = await Promise.all(
      projects.map(async (p) => {
        const ticketsByStage = await this.tracker.countByStage(p.id);
        const { runsAtOnce, paused, lastDispatch } = p;
        return {
          key: p.key,
          name: p.name,
          ticketsByStage,
          dispatch: { runsAtOnce, paused, lastDispatch },
        };
      }),
    );
    const needs = waitingCounts(inbox);
    return {
      projects: counted,
      needsYou: { tickets: needs.total, stale: needs.stale },
    };
  }

  private async require(projectId: string, ticketId: string): Promise<Ticket> {
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) throw notFound("ticket", ticketId);
    return ticket;
  }

  /** A question answered meanwhile is skipped (`conflict`); it is no longer open either way. */
  private async withdrawOpenQuestions(ticketId: string, actor: EventActor): Promise<void> {
    for (const q of await this.tracker.listQuestions({ ticketId, status: "open" })) {
      try {
        await this.tracker.withdrawQuestion(q.id, actor);
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
  }

  private async openQuestionCount(ticketId: string): Promise<number> {
    return (await this.tracker.listQuestions({ ticketId, status: "open" })).length;
  }
}

function stripUndefined<T extends object>(value: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

/**
 * ADR-0164: an epic's stage follows its tickets, so nobody moves it, forced or not. Three moves
 * stay: reopening a Cancelled epic; the owner closing one that waits for his check
 * (`needsCheck`, Ready for review → Done), unless its last e2e run failed (AI-858); and the
 * owner forcing an epic held in Ready for review by a failed e2e run to Done (logged as forced),
 * so an epic whose e2e can't run again isn't stuck.
 */
function checkEpicMove(epic: Ticket, to: Stage, actor: EventActor, force = false): void {
  if (epic.stage === "cancelled" && to === "backlog") return;
  // AI-858: an epic whose last e2e run failed closes only when a later run passes, or when the
  // owner forces it once all its tickets are Done.
  const refused = to === "done" ? e2eCloseRefusal(epic) : null;
  if (refused) {
    if (!force || epic.stage !== "ready_for_review") {
      throw new DomainError("invalid_transition", refused);
    }
    requireCan(actor, "epic_check", epic.projectId);
    return;
  }
  if (epic.needsCheck && epic.stage === "ready_for_review" && to === "done") {
    requireCan(actor, "epic_check", epic.projectId);
    return;
  }
  throw new DomainError(
    "invalid_transition",
    `${epic.key} is an epic: its state follows its tickets, so it can't be moved`,
  );
}

/** Whether a `fields_changed` event's data turned an assumption to accepted (AI-1088). */
function acceptsAssumption(data: Record<string, unknown>): boolean {
  const change = (data.diff as Record<string, { from?: unknown; to?: unknown }> | undefined)
    ?.refineAssumptions;
  if (!change) return false;
  const accepted = (list: unknown) =>
    Array.isArray(list)
      ? list.filter((a) => (a as { status?: unknown } | null)?.status === "accepted").length
      : 0;
  return accepted(change.to) > accepted(change.from);
}
