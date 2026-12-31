import type { ProviderKey } from "@andy/contracts";
import {
  type DispatchDecision,
  type DispatchIdleReason,
  type Project,
  type QuotaLevel,
  type QuotaStore,
  type Run,
  type RunStore,
  type Ticket,
  type WorkTracker,
  type NeedsYouCause,
  type StartFailure,
} from "@andy/contracts";
import { MilestoneHolds, milestoneOrderOf, type MilestoneReader } from "./milestone-holds";
import { MAX_BUILD_RUNS_PER_TICKET, unfinishedBlockers } from "./builds";
import {
  countsTowardBuildLimit,
  mayDispatch,
  waitsForSlot,
  waitsOnAndyForCap,
} from "./dispatch-caps";
import { blockingRun, editingRuns } from "./dispatch-conflicts";
import { slotOrder } from "./dispatch-order";
import { checkDorToBuild } from "./dor";
import {
  blockerCycleMembers,
  epicBuildsInFlight,
  epicLimit,
  type BuildWait,
} from "./epic-schedule";
import { atLeaseCap, blockingLease } from "./file-leases";
import { isLiveCheck, LiveCheckUnanswered, MAX_LIVE_CHECK_RUNS_PER_TICKET } from "./live-check";
import { dispatchQuotaLevel, quotaBrakeReached, subscriptionQuotaLevels } from "./route-fallback";
import type { EffectiveRouting } from "./route-resolver";
import type { RouteFallback, RunService } from "./runs";
import { readySkip } from "./next-up";
import { deniedTouches } from "./protected-route";
import { GitHubUnanswered } from "./errors";
import { DomainError } from "./tickets";
import { flagForAndy, flagStartFailed } from "./needs-you-reason";
import { firstDispatchFailure } from "./start-refusal";
import { urgentFirst } from "./urgent";

/** Whether the ticket is in Needs-you for a `blockedBy` cycle (AI-848). */
function cycleFlagged(t: Ticket): boolean {
  return (
    t.needsAttention &&
    t.needsYouReason?.kind === "system" &&
    t.needsYouReason.cause === "blocker_cycle"
  );
}

/** The task a Ready ticket starts: a live check runs its own, never a build (AI-1468). */
const taskStep = (t: Ticket) => (isLiveCheck(t) ? "live-check" : "build");

/** A Ready ticket that didn't start on this pass, with its wait reason (AI-848). */
function waits(ticket: Ticket, reason: BuildWait, fields: object = {}) {
  log("INFO", "build waits", { ticket: ticket.key, reason, ...fields });
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "build-dispatch", ...fields }));
}

/**
 * Starts build runs without Andy (ARCHITECTURE §4.1 Ready, ADR-0063), only in projects with
 * `autoBuild` on (default off). Event-driven, no polling: called when a ticket reaches Ready,
 * when a run ends (report or watchdog), when a cancel frees the run slot, when a blocker
 * reaches Done (AI-679: its merged PR too), and when `autoBuild`
 * or the dial is changed. Each call takes waiting Ready tickets urgent first (AI-1151), then by
 * rank (order is priority, ADR-0058) while `mayDispatch` says start, and stores its last decision on the project (ADR-0079).
 *
 * A Ready ticket above the project's `autoBuildMaxSize`, or with no size while one is set, waits
 * for Andy's start (AI-725, ADR-0249); with nothing else started, the decision is `size_held`.
 * A Ready ticket waits when it isn't an epic, assigned to Andy (`overrides.assignee: "me"`), archived or flagged Needs-you, meets the Definition of Ready,
 * has every `blockedBy` ticket Done and is under its build-run cap. A ticket whose `touches`
 * overlap a build run in flight in the project is skipped for the next one in rank order
 * (ADR-0080), and so is one whose touches overlap a file lease another ticket holds (AI-847,
 * ADR-0307); with nothing else started, the decision is `touches_overlap`.
 *
 * Epics (AI-848): a ticket of an epic waits while the epic has `epicLimit` builds in flight
 * (`epic_cap` when nothing else started), and a ticket on a `blockedBy` cycle never starts: its
 * epic is flagged Needs-you (`blocker_cycle`) until a pass finds the cycle gone. Each ticket that
 * doesn't start is logged with its wait reason (`BuildWait`).
 */
export class BuildDispatcher {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly runStore: RunStore,
    private readonly runs: RunService,
    private readonly now: () => Date = () => new Date(),
    /** Null when no readings are kept: quota then reads unknown, which doesn't stop dispatch. */
    private readonly quota: QuotaStore | null = null,
    /** Milestones (ADR-0131); null: a ticket with a milestone is held, one without runs. */
    private readonly milestones: MilestoneReader | null = null,
  ) {}

  /** Starts waiting builds in the project up to the caps; the first run, or null. Never throws. */
  async next(projectId: string): Promise<Run | null> {
    try {
      return await this.dispatch(projectId);
    } catch (err) {
      log("ERROR", "build dispatch failed", { projectId, error: String(err) });
      return null;
    }
  }

  /**
   * Gives projects idle on the global cap a turn, in `slotOrder` (priority, then longest wait;
   * AI-1061), before the project that freed a slot can refill it (ADR-0079). Never throws.
   */
  async wakeGlobalCapWaiters(exceptProjectId: string): Promise<void> {
    try {
      const waiting = slotOrder(
        (await this.tracker.listProjects()).filter(
          (p) => p.id !== exceptProjectId && waitsForSlot(p.lastDispatch?.decision),
        ),
        this.now(),
      );
      for (const p of waiting) await this.next(p.id);
    } catch (err) {
      log("ERROR", "waking projects at the global cap failed", { error: String(err) });
    }
  }

  private async dispatch(projectId: string): Promise<Run | null> {
    if (!this.runs.canDispatch) return null;
    const project = await this.tracker.getProject(projectId);
    if (!project?.autoBuild || !project.buildEnabled) return null;
    // AI-315: only the lanes dispatch uses, by stage, never the whole project (Done, Cancelled
    // and archived tickets would be read on every dispatch event).
    const tickets = await this.dispatchTickets(projectId);
    const prsWaiting = await this.prsWaiting(tickets);
    // AI-261: M10.14: each subscription's level under the project's routing. Dispatch idles at
    // the reserve only when no provider on has room; each start then skips routes without it.
    const routing = await this.runs.routingOf(projectId);
    const fallback: RouteFallback = { levels: await this.quotaLevels(routing) };
    const quotaLevel = dispatchQuotaLevel(fallback.levels, routing.providers);
    // AI-849: at 90% of a quota cap nothing new starts. A failed reading starts nothing and is
    // logged; the error is rethrown to `next`, which logs it.
    const capBrake = await quotaBrakeReached(this.quota, routing, this.now());
    const check = async (): Promise<"start" | DispatchIdleReason> => {
      const active = await this.runs.activeCounts(projectId);
      return mayDispatch(project, {
        projectActive: active.project,
        globalActive: active.global,
        prsWaiting,
        quotaLevel,
      });
    };

    let first: Run | null = null;
    let overlapSkipped = false;
    // AI-306: tickets whose milestone isn't approved stay in Ready; one read per milestone.
    // AI-482: with milestones in order, also those behind an earlier milestone not done.
    const holds = new MilestoneHolds(
      this.milestones,
      projectId,
      milestoneOrderOf(project, this.tracker),
    );
    let milestoneHeld = false;
    // AI-725: Ready tickets passed over only for the project's largest auto-build size.
    let sizeHeld = false;
    // Build runs in flight here, kept current as this call starts more (ADR-0080).
    const inFlight = editingRuns(await this.runStore.listActive(projectId), this.now());
    // AI-847 (ADR-0307): file leases held until a ticket's PR merges or closes.
    const leases = await this.runs.heldLeases(projectId);
    // AI-848: builds in flight per epic, kept current as this call starts more.
    const limit = epicLimit(project);
    const epicActive = epicBuildsInFlight(inFlight, tickets);
    let epicHeld = false;
    let capHeld = false;
    const cycle = blockerCycleMembers(tickets.filter((t) => t.type !== "epic"));
    await this.settleCycleFlags(tickets, cycle);
    let verdict = await check();
    // listTickets is sorted by rank: the first waiting ticket is the top of the order, after
    // the urgent ones (AI-1151), which take the free slot first.
    for (const ticket of urgentFirst(
      tickets.filter((t) => t.stage === "ready"),
      (t) => t,
    )) {
      if (verdict !== "start") break;
      // Epics, Andy's own work, other workers, archived and Needs-you tickets: the filter the
      // digest's next-up dry run shares (AI-385).
      const skip = readySkip(ticket, tickets, project);
      if (skip) {
        if (skip === "size") {
          sizeHeld = true;
          log("INFO", "build waits: above the auto-build size", {
            ticket: ticket.key,
            size: ticket.size,
            maxSize: project.autoBuildMaxSize,
          });
        }
        // AI-1253: skipped, never flagged or given to Andy; the skip's reason says why.
        if (skip === "denied_paths") {
          log("INFO", "build waits: touches paths a build can't edit", {
            ticket: ticket.key,
            denied: deniedTouches(ticket.touches),
          });
        }
        continue;
      }
      const hold = await holds.reasonFor(ticket, tickets);
      if (hold) {
        milestoneHeld = true;
        log("INFO", "build waits: milestone not approved", { ticket: ticket.key, reason: hold });
        continue;
      }
      if (cycle.has(ticket.id)) {
        waits(ticket, "blocker_cycle");
        continue;
      }
      const epicId = ticket.parentId;
      if (epicId && (epicActive.get(epicId) ?? 0) >= limit) {
        epicHeld = true;
        waits(ticket, "epic_cap", {
          epic: tickets.find((t) => t.id === epicId)?.key ?? null,
          limit,
        });
        continue;
      }
      // AI-1468: a live check edits nothing, so no file overlap or lease holds it.
      const edits = !isLiveCheck(ticket);
      const blocker = edits ? blockingRun(ticket, inFlight) : null;
      if (blocker) {
        overlapSkipped = true;
        log("INFO", "build waits: touches overlap a run in flight", {
          ticket: ticket.key,
          reason: "touches_overlap",
          blockingTicket: tickets.find((t) => t.id === blocker.ticketId)?.key ?? null,
          blockingRunId: blocker.id,
        });
        continue;
      }
      const lease = edits ? blockingLease(ticket, leases) : null;
      if (lease) {
        overlapSkipped = true;
        log("INFO", "build waits: touches overlap a file lease", {
          ticket: ticket.key,
          reason: "touches_overlap",
          blockingTicket: lease.ticketKey,
        });
        continue;
      }
      // At the lease cap, a start would be refused and fail a counted build run: wait instead.
      if (edits && atLeaseCap(ticket.id, leases)) {
        overlapSkipped = true;
        log("INFO", "build waits: the project holds the most file leases it may", {
          ticket: ticket.key,
          reason: "file_lease_cap",
          leases: leases.length,
        });
        continue;
      }
      if (capBrake) {
        capHeld = true;
        waits(ticket, "cap");
        continue;
      }
      const wait = await this.waitReason(ticket);
      if (wait) {
        waits(ticket, wait);
        continue;
      }
      try {
        const run = await this.runs.start(projectId, ticket.id, "build", undefined, {
          avoidOverlap: true,
          fallback,
        });
        log("INFO", edits ? "build started on its own" : "live check started on its own", {
          ticket: ticket.key,
          runId: run.id,
          step: run.step,
        });
        first ??= run;
        if (!edits) {
          verdict = await check();
          continue;
        }
        inFlight.push(...editingRuns([run], this.now()));
        if (epicId) epicActive.set(epicId, (epicActive.get(epicId) ?? 0) + 1);
        // Its new lease counts toward the cap for the rest of this call.
        if (!leases.some((l) => l.ticketId === ticket.id)) {
          leases.push({
            ticketId: ticket.id,
            ticketKey: ticket.key,
            paths: [...run.touches],
            takenAt: this.now().toISOString(),
          });
        }
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        if (err instanceof LiveCheckUnanswered) {
          log("INFO", "live check has nothing to read", { ticket: ticket.key });
          continue;
        }
        // It stays Ready and is tried again; the tickets after it don't wait for its evidence.
        if (err instanceof GitHubUnanswered) {
          log("WARNING", "live check waits for GitHub", { ticket: ticket.key });
          await this.runs.retryAfterLimit(err.until);
          continue;
        }
        // run_limit: another start won the race. not_buildable: the ticket changed meanwhile.
        log("WARNING", "build not started", { ticket: ticket.key, reason: err.message });
        // AI-931: a first dispatch error may be transient; the next pass tries once more.
        if (
          err.code === "dispatch_failed" &&
          !firstDispatchFailure(
            await this.runStore.listForTicket(projectId, ticket.id, taskStep(ticket)),
            taskStep(ticket),
          )
        ) {
          await this.flag(
            ticket,
            `Build couldn't start: ${err.message}. Start it again from the ticket.`,
            "start_failed",
            { refusedBy: "dispatch", step: "build" },
          );
        }
        // AI-248, AI-261: a task with no route left (every one at its reserve or refused at a
        // spend cap) idles dispatch with that reason.
        if (err.code === "spend_cap" || err.code === "quota_reserve")
          await this.record(project, err.code, first !== null);
        return first;
      }
      verdict = await check();
    }
    const decision =
      verdict !== "start"
        ? verdict
        : first
          ? "started"
          : overlapSkipped
            ? "touches_overlap"
            : capHeld
              ? "quota_reserve"
              : epicHeld
                ? "epic_cap"
                : milestoneHeld
                  ? "milestone_held"
                  : sizeHeld
                    ? "size_held"
                    : "nothing_ready";
    await this.record(project, decision, first !== null);
    return first;
  }

  /**
   * Stores the decision when it changed or a run started: `at` says since when, repeats cost no
   * write, and a project that just took a slot goes behind the others waiting for one.
   */
  private async record(
    project: Project,
    decision: DispatchDecision,
    startedRun: boolean,
  ): Promise<void> {
    if (decision !== "started" && decision !== "nothing_ready") {
      log("INFO", "build dispatch idle", { projectId: project.id, reason: decision });
    }
    if (project.lastDispatch?.decision === decision && !startedRun) return;
    await this.tracker.updateProject(project.id, {
      lastDispatch: { decision, at: this.now().toISOString() },
    });
  }

  /** Tickets in Ready for review (an open PR, by the stage rules) whose PR a build run opened. */
  /**
   * What one dispatch reads (AI-315): the Ready lane (rank order), Ready for review (PRs
   * waiting), In progress (the tickets runs in flight belong to), and each Ready ticket's epic
   * for its overrides (AI-116), by id, and a child epic's parent for its milestone (AI-306).
   * Lanes outside Done and Cancelled hold no archived tickets.
   */
  private async dispatchTickets(projectId: string): Promise<Ticket[]> {
    const [ready, review, building] = await Promise.all(
      (["ready", "ready_for_review", "in_progress"] as const).map((stage) =>
        this.tracker.listTickets(projectId, { stage }),
      ),
    );
    const lanes = [...ready!, ...review!, ...building!];
    const parents = await this.parentsOf(projectId, ready!, lanes);
    // ADR-0131: epics nest one level, so a child epic's parent is the top-level epic. A Ready
    // ticket's epic may be in a lane already (a child epic in Ready), not only fetched.
    const known = new Map([...lanes, ...parents].map((t) => [t.id, t]));
    const epics = ready!.flatMap((t) =>
      t.parentId && known.has(t.parentId) ? [known.get(t.parentId)!] : [],
    );
    const tops = await this.parentsOf(projectId, epics, [...known.values()]);
    return [...lanes, ...parents, ...tops];
  }

  /** The parents of `of` missing from `known`, one `getTicket` each; absent ones left out. */
  private async parentsOf(projectId: string, of: Ticket[], known: Ticket[]): Promise<Ticket[]> {
    const ids = new Set(known.map((t) => t.id));
    const missing = [
      ...new Set(of.flatMap((t) => (t.parentId && !ids.has(t.parentId) ? [t.parentId] : []))),
    ];
    const found = await Promise.all(missing.map((id) => this.tracker.getTicket(projectId, id)));
    return found.filter((t): t is Ticket => t !== null);
  }

  /** Reads only each in-review ticket's builds: all `capWaitOf` looks at (AI-1491). */
  private async prsWaiting(tickets: Ticket[]): Promise<number> {
    const waiting = await Promise.all(
      tickets
        .filter((t) => t.stage === "ready_for_review")
        .map(async (t) =>
          waitsOnAndyForCap(t, await this.runStore.listForTicket(t.projectId, t.id, "build")),
        ),
    );
    return waiting.filter(Boolean).length;
  }

  /** The level of each subscription on in `routing`; none without a quota store (unknown). */
  private async quotaLevels(
    routing: EffectiveRouting,
  ): Promise<Partial<Record<ProviderKey, QuotaLevel>>> {
    return subscriptionQuotaLevels(this.quota, routing, this.now());
  }

  /**
   * AI-848: flags the epic of each ticket on a `blockedBy` cycle (`cycle`, among the lanes read,
   * none Done) Needs-you (`blocker_cycle`) once, and clears that flag on an epic read here whose
   * tickets no longer form one. A Ready ticket on a cycle with no epic read here is flagged
   * itself. Epics are read only as the parent of a ticket in a lane read. An epic flagged for
   * another cause keeps that flag; the cycle flag follows on the first pass after it clears. A
   * failed write is logged: the cycle's tickets still wait, and the rest of the pass goes on.
   */
  private async settleCycleFlags(tickets: Ticket[], cycle: ReadonlySet<string>): Promise<void> {
    const epics = new Set(tickets.filter((t) => t.type === "epic").map((t) => t.id));
    // A ticket outside any epic read here carries its own flag: a Ready one on a cycle, or one
    // flagged before (AI-848 review: a cycle with no epic would otherwise wait unflagged).
    const loose = tickets.filter(
      (t) =>
        t.type !== "epic" &&
        !(t.parentId && epics.has(t.parentId)) &&
        ((t.stage === "ready" && cycle.has(t.id)) || cycleFlagged(t)),
    );
    for (const holder of [...tickets.filter((t) => epics.has(t.id)), ...loose]) {
      const members = epics.has(holder.id)
        ? tickets.filter((t) => t.parentId === holder.id && cycle.has(t.id))
        : tickets.filter((t) => t.id === holder.id && cycle.has(t.id));
      try {
        await this.settleCycleFlag(holder, members);
      } catch (err) {
        log("ERROR", "blocker cycle flag not written", { ticket: holder.key, error: String(err) });
      }
    }
  }

  /** Flags `holder` (an epic, or a ticket with none) while `members` sit on a cycle; clears it after. */
  private async settleCycleFlag(holder: Ticket, members: Ticket[]): Promise<void> {
    if (members.length > 0 && !holder.needsAttention) {
      const keys = members.map((t) => t.key).join(", ");
      log("WARNING", "build waits: tickets block each other in a cycle", {
        ticket: holder.key,
        tickets: keys,
      });
      const note =
        holder.type === "epic"
          ? `${keys} block each other in a cycle, so none of them can start.`
          : `${keys} is on a Blocked by cycle, so it can't start.`;
      await this.flag(
        holder,
        `${note} Remove one ticket of the cycle from another's Blocked by.`,
        "blocker_cycle",
      );
    } else if (members.length === 0 && cycleFlagged(holder)) {
      await this.tracker.updateTicket(
        holder.projectId,
        holder.id,
        { fields: { needsAttention: false, needsYouReason: null } },
        "system",
      );
    }
  }

  /** Why a Ready ticket can't build now, or null when it can. */
  private async waitReason(ticket: Ticket): Promise<BuildWait | null> {
    const open = await this.tracker.listQuestions({ ticketId: ticket.id, status: "open" });
    if (!checkDorToBuild(ticket, open.length).met) return "not_ready";
    if (unfinishedBlockers(ticket, await this.runs.blockerStages(ticket)).length > 0) {
      return "blocker";
    }
    const live = isLiveCheck(ticket);
    const step = taskStep(ticket);
    const ran = (await this.runStore.listForTicket(ticket.projectId, ticket.id)).filter(
      (r) => r.step === step && countsTowardBuildLimit(r),
    ).length;
    if (ran >= (live ? MAX_LIVE_CHECK_RUNS_PER_TICKET : MAX_BUILD_RUNS_PER_TICKET)) {
      const what = live
        ? `The live check ran ${ran} times without settling the ticket`
        : `Build ran ${ran} times without a merged change`;
      await this.flag(
        ticket,
        `${what}. Read the last task's reason, then start it again from the ticket (your own start isn't capped) or send it back to refine.`,
        "build_cap",
      );
      return "build_cap";
    }
    return null;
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
