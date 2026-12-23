import {
  compareRanks,
  type Run,
  type RunStore,
  type Ticket,
  type WorkTracker,
  type NeedsYouCause,
  type StartFailure,
} from "@andy/contracts";
import { isInFlight, wasDispatched } from "./dispatch-caps";
import { countsForDial } from "./runs/shared";
import { checkDor, heldGaps } from "./dor";
import {
  epicChainOf,
  MilestoneHolds,
  milestoneOrderOf,
  type MilestoneReader,
} from "./milestone-holds";
import { MAX_REFINE_RUNS_PER_TICKET, type RunService } from "./runs";
import { heldClaims } from "./refine-gate";
import { RefineRunsSeen } from "./refine-runs-seen";
import { DomainError } from "./tickets";
import { flagForAndy, flagStartFailed } from "./needs-you-reason";
import { firstDispatchFailure } from "./start-refusal";
import { isUrgent, urgentFirst } from "./urgent";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "refine-dispatch", ...fields }));
}

/**
 * Starts refine without Andy (ARCHITECTURE §4.3, ADR-0054, ADR-0075). Event-driven, no polling:
 * called when a ticket enters Up next, when a ticket's last open question is answered, and when a
 * run ends. Each call starts refines for the first waiting tickets in Up next, urgent ones first
 * (AI-1151), while the project's dial (ADR-0248) has a free slot and refines hold at most
 * `refineSlots` of it, so builds keep the rest (AI-1094); the others wait for the next event.
 *
 * Ideas are never refined. An Up-next ticket waits when it has no open questions, isn't flagged
 * Needs-you, and any of: it entered Up next since its last refine; Andy answered a
 * promoted assumption; or its last refine succeeded and the Ready checklist is still unmet
 * after his answers. A failed refine is never retried here: it flags Needs-you and Andy decides.
 *
 * `askHeld` asks held gaps (AI-75, ADR-0087) as far as the question caps allow; the API calls it
 * on every dispatch event. There is no timer, so a gap held by the daily cap is asked at the
 * first dispatch event after the window. Asking costs no run, so it doesn't wait for auto-refine,
 * a free run slot or the executor; a paused project asks nothing.
 */
/** Refines in flight at most: half the project's dial, at least one, so builds keep the rest. */
export function refineSlots(runsAtOnce: number): number {
  return Math.max(1, Math.floor(runsAtOnce / 2));
}

export class RefineDispatcher {
  /** Up next tickets' refine tasks between dispatch events (AI-1040). */
  private readonly seen: RefineRunsSeen;

  constructor(
    private readonly tracker: WorkTracker,
    private readonly runStore: RunStore,
    private readonly runs: RunService,
    private readonly now: () => Date = () => new Date(),
    /** Milestones (ADR-0131); null: a ticket with a milestone is held, one without runs. */
    private readonly milestones: MilestoneReader | null = null,
  ) {
    this.seen = new RefineRunsSeen(runStore, now);
  }

  /**
   * Starts the next waiting refine in the project; null when nothing started. Never throws.
   * `urgentOnly` (AI-1151): only urgent tickets, so the API can give them a free slot before the
   * build dispatcher takes it; with none in Up next it stops after the Up next read.
   */
  async next(projectId: string, opts: { urgentOnly?: boolean } = {}): Promise<Run | null> {
    try {
      return await this.dispatch(projectId, opts.urgentOnly === true);
    } catch (err) {
      log("ERROR", "refine dispatch failed", { projectId, error: String(err) });
      return null;
    }
  }

  private async dispatch(projectId: string, urgentOnly: boolean): Promise<Run | null> {
    if (!this.runs.canDispatch) return null;
    const project = await this.tracker.getProject(projectId);
    if (!project?.autoRefine || project.paused) return null;
    const active = await this.runStore.listActive(projectId);
    let free = this.freeRefineSlots(active, project.runsAtOnce);
    const candidates = await this.candidates(projectId, urgentOnly, free);
    if (candidates.length === 0) return null;
    // AI-1040: Up next tickets' refine tasks are read again only where one changed.
    await this.seen.refresh(projectId, active);
    // AI-306: a ticket whose milestone isn't approved stays in Up next. Epics read once each.
    // AI-482: with milestones in order, also behind an earlier milestone that isn't done.
    const holds = new MilestoneHolds(
      this.milestones,
      projectId,
      milestoneOrderOf(project, this.tracker),
    );
    const epics: Ticket[] = [];
    // AI-949: every Up next ticket's open questions in one read, not one read per ticket.
    const asked = new Set(
      (await this.tracker.listQuestions({ projectId, status: "open" })).map((q) => q.ticketId),
    );

    let first: Run | null = null;
    for (const ticket of candidates) {
      // Backlog only, so Done and cancelled tickets never qualify; nor do hidden ones. Epics do
      // (AI-115): their refine splits them into stories.
      if (ticket.archived || ticket.needsAttention) continue;
      epics.push(...(await epicChainOf(this.tracker, ticket, epics)));
      const hold = await holds.reasonFor(ticket, epics);
      if (hold) {
        log("INFO", "refine waits: milestone not approved", { ticket: ticket.key, reason: hold });
        continue;
      }
      if (asked.has(ticket.id) || !(await this.waiting(ticket))) continue;
      const run = await this.startOne(projectId, ticket);
      if (!run) return first;
      first ??= run;
      if (--free <= 0) return first;
    }
    return first;
  }

  /** Starts the ticket's refine; null when it couldn't start, which ends this dispatch. */
  private async startOne(projectId: string, ticket: Ticket): Promise<Run | null> {
    try {
      const run = await this.runs.start(projectId, ticket.id, "refine");
      log("INFO", "refine started on its own", { ticket: ticket.key, runId: run.id });
      return run;
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      // run_limit: another start won the race. not_refinable: the ticket changed meanwhile.
      log("WARNING", "refine not started", { ticket: ticket.key, reason: err.message });
      // AI-931: a first dispatch error may be transient; the next pass tries once more.
      if (
        err.code === "dispatch_failed" &&
        !firstDispatchFailure(
          await this.runStore.listForTicket(projectId, ticket.id, "refine"),
          "refine",
        )
      ) {
        await this.flag(
          ticket,
          `Refine couldn't start: ${err.message}. Start it again from the ticket.`,
          "start_failed",
          { refusedBy: "dispatch", step: "refine" },
        );
      }
      return null;
    }
  }

  /**
   * Asks held gaps in Up-next order, each ticket against the caps as they stand after the last;
   * returns how many it asked. Never throws.
   */
  async askHeld(projectId: string): Promise<number> {
    // One at a time per project in this instance, so two events can't both spend the same
    // daily slots on different tickets. Across instances a small overshoot remains (ADR-0087).
    const prev = this.heldQueue.get(projectId) ?? Promise.resolve(0);
    const next = prev.then(() => this.askHeldNow(projectId));
    this.heldQueue.set(projectId, next);
    try {
      return await next;
    } finally {
      if (this.heldQueue.get(projectId) === next) this.heldQueue.delete(projectId);
    }
  }

  private readonly heldQueue = new Map<string, Promise<number>>();

  private async askHeldNow(projectId: string): Promise<number> {
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project || project.paused) return 0;
      return await this.askHeldIn(projectId);
    } catch (err) {
      log("ERROR", "held gaps not asked", { projectId, error: String(err) });
      return 0;
    }
  }

  private async askHeldIn(projectId: string): Promise<number> {
    const gate = this.runs.refineGate();
    // AI-1040: only tickets with a held gap or a claimed one read anything; the rest of Up next
    // read the ticket's questions and the day's questions on every dispatch event.
    const tickets = (await this.upNext(projectId)).filter(
      (t) => !t.archived && (heldGaps(t).length > 0 || heldClaims(t).length > 0),
    );
    if (tickets.length === 0) return 0;
    let room = tickets.some((t) => heldGaps(t).length > 0) ? await gate.dailyRoom(projectId) : 0;
    // A claim whose question is open was asked: nothing to re-ask.
    const open = tickets.some((t) => heldClaims(t).length > 0)
      ? new Set((await this.tracker.listQuestions({ projectId, status: "open" })).map((q) => q.id))
      : new Set<string>();
    let asked = 0;
    for (const ticket of tickets) {
      const lost = heldClaims(ticket).filter((a) => !open.has(a.questionId)).length;
      if (lost === 0 && (room <= 0 || heldGaps(ticket).length === 0)) continue;
      try {
        const n = await gate.askHeld(ticket);
        asked += n;
        // Re-asks take no new slot.
        room -= Math.max(0, n - lost);
      } catch (err) {
        // A conflict means the ticket changed meanwhile; the next dispatch event tries again.
        log("WARNING", "held gaps not asked", { ticket: ticket.key, error: String(err) });
      }
    }
    return asked;
  }

  /**
   * Up next in the dispatcher's order; with `urgentOnly`, only its urgent tickets (AI-1151).
   * None, unread, with no free refine slot.
   */
  private async candidates(
    projectId: string,
    urgentOnly: boolean,
    free: number,
  ): Promise<Ticket[]> {
    if (free <= 0) return [];
    const upNext = await this.upNext(projectId);
    return urgentOnly ? upNext.filter(isUrgent) : upNext;
  }

  /** Up next in the dispatcher's order: urgent first (AI-1151), then Up next rank. */
  private async upNext(projectId: string): Promise<Ticket[]> {
    // Up next only, not all of the Backlog (AI-315).
    return urgentFirst(
      (await this.tracker.listTickets(projectId, { upNext: true }))
        .filter((t) => t.upNextRank !== null)
        .sort((a, b) => compareRanks(a.upNextRank ?? "", b.upNextRank ?? "")),
      (t) => t,
    );
  }

  /**
   * How many refines may start now (AI-1094): the dial's free slots (in-flight runs it counts,
   * as `RunService.start` does), but never past `refineSlots` refines in flight.
   */
  private freeRefineSlots(active: readonly Run[], runsAtOnce: number): number {
    const inFlight = active.filter((r) => isInFlight(r, this.now()) && countsForDial(r));
    const refining = inFlight.filter((r) => r.step === "refine").length;
    return Math.min(runsAtOnce - inFlight.length, refineSlots(runsAtOnce) - refining);
  }

  /** Whether refine should run on the ticket; the caller has checked it has no open question. */
  private async waiting(ticket: Ticket): Promise<boolean> {
    // AI-949: refine runs only. AI-1040: read again only when one changed since the last event.
    const refines = await this.seen.forTicket(ticket.projectId, ticket.id);
    const entered = ticket.upNextAt;
    const newEntry = entered !== null && !refines.some((r) => (r.createdAt ?? "") >= entered);
    const gapAnswered = ticket.refineAssumptions.some((a) => a.status === "answered");
    const latest = refines[0];
    const dor = checkDor(ticket, 0);
    if (!newEntry && !gapAnswered) {
      if (!latest || latest.status !== "succeeded" || dor.met) return false;
    }
    const counted = refines.filter(wasDispatched).length;
    if (counted >= MAX_REFINE_RUNS_PER_TICKET) {
      const still = dor.met
        ? ""
        : ` and the Ready checklist still misses: ${dor.missing.join(", ")}`;
      await this.flag(
        ticket,
        `Refine ran ${counted} times${still}. Refine with Claude on the ticket to finish it.`,
        "refine_cap",
      );
      return false;
    }
    return true;
  }

  /** Puts the ticket in Needs-you with the reason as a comment; the flag keeps it skipped. */
  private async flag(
    ticket: Ticket,
    reason: string,
    cause: NeedsYouCause,
    start?: StartFailure,
  ): Promise<void> {
    if (start) await flagStartFailed(this.tracker, ticket, reason, this.now(), { start });
    else await flagForAndy(this.tracker, ticket, cause, reason, this.now());
  }
}
