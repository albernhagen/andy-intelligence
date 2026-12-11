import {
  ProviderKey,
  type DispatchDecision,
  type DispatchIdleReason,
  type PlanApproval,
  type Project,
  type QuotaLevel,
  type QuotaStore,
  type Run,
  type Runner,
  type RunStore,
  type Ticket,
  type WorkTracker,
  type NeedsYouCause,
} from "@andy/contracts";
import { MilestoneHolds, milestoneOrderOf, type MilestoneReader } from "./milestone-holds";
import { MAX_BUILD_RUNS_PER_TICKET, unfinishedBlockers } from "./builds";
import { mayDispatch, waitsForSlot, wasDispatched } from "./dispatch-caps";
import { blockingRun, editingRuns } from "./dispatch-conflicts";
import { checkDor } from "./dor";
import { MAX_PLAN_RUNS_PER_TICKET, planRequired } from "./plans";
import { dispatchQuotaLevel, subscriptionQuotaLevels } from "./route-fallback";
import type { EffectiveRouting } from "./route-resolver";
import { blockersDoneAt, replanNote, staleBlocker, writtenPlan } from "./replan";
import type { RouteFallback, RunService } from "./runs";
import { ACTIONS_ROUTE, type DispatchRoute } from "./executor";
import { readySkip } from "./next-up";
import { DomainError } from "./tickets";
import { flagForAndy } from "./needs-you-reason";

/** What the dispatcher starts for a ticket; `replanFor` names the blocker that made its plan stale. */
type Start = { step: "build"; replanFor: null } | { step: "plan"; replanFor: string };
const BUILD: Start = { step: "build", replanFor: null };

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "build-dispatch", ...fields }));
}

/**
 * Starts build runs without Andy (ARCHITECTURE §4.1 Ready, ADR-0063), only in projects with
 * `autoBuild` on (default off). Event-driven, no polling: called when a ticket reaches Ready,
 * when a run ends (report or watchdog), when a cancel frees the run slot, when a blocker
 * reaches Done (AI-679: its merged PR too), and when `autoBuild`
 * or the dial is changed. Each call takes waiting Ready tickets by rank (order is priority,
 * ADR-0058) while `mayDispatch` says start, and stores its last decision on the project (ADR-0079).
 *
 * A Ready ticket above the project's `autoBuildMaxSize`, or with no size while one is set, waits
 * for Andy's start (AI-725, ADR-0249); with nothing else started, the decision is `size_held`.
 * A Ready ticket waits when it isn't an epic, assigned to Andy (`overrides.assignee: "me"`), archived or flagged Needs-you, meets the Definition of Ready,
 * has every `blockedBy` ticket Done and is under its build-run cap. A ticket whose `touches`
 * overlap a build run in flight in the project is skipped for the next one in rank order
 * (ADR-0080); with nothing else started, the decision is `touches_overlap`. With plan approval
 * (ADR-0050), a ticket whose plan awaits Andy, is still being planned or was rejected waits for
 * Andy (only he re-plans a rejected plan); one that needs a plan gets a plan run first.
 * A plan written before a `blockedBy` ticket reached Done is re-run before the build, whatever
 * the policy (M4.6: just-in-time re-planning); the new plan then waits for Andy like any other.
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
      return await this.dispatch(projectId, ACTIONS_ROUTE);
    } catch (err) {
      log("ERROR", "build dispatch failed", { projectId, error: String(err) });
      return null;
    }
  }

  /**
   * A local runner's claim (ADR-0089): the same selection and caps, limited to tickets that ask
   * for `local`, starting at most one run, claimed by `runner`. Never throws.
   */
  async claimFor(projectId: string, runner: Runner): Promise<Run | null> {
    try {
      return await this.dispatch(projectId, { kind: "local", runner });
    } catch (err) {
      log("ERROR", "build claim failed", { projectId, runnerId: runner.id, error: String(err) });
      return null;
    }
  }

  /**
   * Gives projects idle on the global cap a turn, longest wait first, before the project that
   * freed a slot can refill it (ADR-0079). Never throws.
   */
  async wakeGlobalCapWaiters(exceptProjectId: string): Promise<void> {
    try {
      const waiting = (await this.tracker.listProjects())
        .filter((p) => p.id !== exceptProjectId && waitsForSlot(p.lastDispatch?.decision))
        .sort((a, b) => a.lastDispatch!.at.localeCompare(b.lastDispatch!.at));
      for (const p of waiting) await this.next(p.id);
    } catch (err) {
      log("ERROR", "waking projects at the global cap failed", { error: String(err) });
    }
  }

  private async dispatch(projectId: string, route: DispatchRoute): Promise<Run | null> {
    const local = route.kind === "local";
    if (!local && !this.runs.canDispatch) return null;
    const project = await this.tracker.getProject(projectId);
    if (!project?.autoBuild || !project.buildEnabled) return null;
    // The claiming runner is present by definition; the cloud dispatcher asks (ADR-0089).
    const runnerPresent = local || (await this.runs.runnerPresent(projectId));
    // AI-315: only the lanes dispatch uses, by stage, never the whole project (Done, Cancelled
    // and archived tickets would be read on every dispatch event).
    const tickets = await this.dispatchTickets(projectId);
    const prsWaiting = await this.prsWaiting(tickets);
    // AI-261: M10.14: each subscription's level under the project's routing. Dispatch idles at
    // the reserve only when no provider on has room; each start then skips routes without it.
    const routing = await this.runs.routingOf(projectId);
    const fallback: RouteFallback = { levels: await this.quotaLevels(routing) };
    const quotaLevel = dispatchQuotaLevel(fallback.levels, routing.providers);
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
    let verdict = await check();
    // listTickets is sorted by rank: the first waiting ticket is the top of the order.
    for (const ticket of tickets.filter((t) => t.stage === "ready")) {
      if (verdict !== "start") break;
      // Epics, Andy's own work, other workers and executors, archived and Needs-you tickets: the
      // filter the digest's next-up dry run shares (AI-385).
      const skip = readySkip(ticket, tickets, project, route, runnerPresent);
      if (skip) {
        if (skip === "size") {
          sizeHeld = true;
          log("INFO", "build waits: above the auto-build size", {
            ticket: ticket.key,
            size: ticket.size,
            maxSize: project.autoBuildMaxSize,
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
      const blocker = blockingRun(ticket, inFlight);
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
      const start = await this.waiting(ticket, project.planApproval);
      if (!start) continue;
      try {
        const run = await this.runs.start(projectId, ticket.id, start.step, undefined, {
          avoidOverlap: true,
          fallback,
          ...(local ? { runner: route.runner } : {}),
        });
        log("INFO", "build started on its own", {
          ticket: ticket.key,
          runId: run.id,
          step: run.step,
          local,
          ...(start.replanFor ? { reason: "plan_stale", blocker: start.replanFor } : {}),
        });
        if (start.replanFor) await this.noteReplan(ticket, start.replanFor);
        // A claim hands the runner one run; it claims again when it has a free slot.
        if (local) return run;
        first ??= run;
        inFlight.push(...editingRuns([run], this.now()));
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        // run_limit: another start won the race. not_buildable: the ticket changed meanwhile.
        log("WARNING", "build not started", { ticket: ticket.key, reason: err.message });
        if (err.code === "dispatch_failed") {
          await this.flag(
            ticket,
            `Build couldn't start: ${err.message}. Start it again from the ticket.`,
            "start_failed",
          );
        }
        // AI-248, AI-261: a task with no route left (every one at its reserve or refused at a
        // spend cap) idles dispatch with that reason.
        if ((err.code === "spend_cap" || err.code === "quota_reserve") && !local)
          await this.record(project, err.code, first !== null);
        return first;
      }
      verdict = await check();
    }
    // A claim every 30 s must not rewrite the project's last decision (the cloud's) each time.
    if (local) return null;
    const decision =
      verdict !== "start"
        ? verdict
        : first
          ? "started"
          : overlapSkipped
            ? "touches_overlap"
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

  private async prsWaiting(tickets: Ticket[]): Promise<number> {
    const waiting = await Promise.all(
      tickets
        .filter((t) => t.stage === "ready_for_review")
        .map(async (t) =>
          (await this.runStore.listForTicket(t.projectId, t.id)).some(
            (r) => r.step === "build" && r.links.pullRequest,
          ),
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

  /** What to start for a waiting ticket, or null when it doesn't wait. */
  private async waiting(ticket: Ticket, policy: PlanApproval): Promise<Start | null> {
    const open = await this.tracker.listQuestions({ ticketId: ticket.id, status: "open" });
    if (!checkDor(ticket, open.length).met) return null;
    if (unfinishedBlockers(ticket, await this.runs.blockerStages(ticket)).length > 0) return null;
    const builds = (await this.runStore.listForTicket(ticket.projectId, ticket.id)).filter(
      (r) => r.step === "build" && wasDispatched(r),
    );
    if (builds.length >= MAX_BUILD_RUNS_PER_TICKET) {
      await this.flag(
        ticket,
        `Build ran ${builds.length} times without a merged change. Read the last task's reason, then start it again from the ticket (your own start isn't capped) or send it back to refine.`,
        "build_cap",
      );
      return null;
    }
    return this.planAllows(ticket, policy);
  }

  /**
   * What the ticket's plan lets start now: a build (`RunService.start` turns it into a plan run
   * when the policy needs one), a plan re-run for a plan older than a blocker's Done, or nothing.
   */
  private async planAllows(ticket: Ticket, policy: PlanApproval): Promise<Start | null> {
    const plan = await this.runs.planStateOf(ticket, undefined, policy);
    let stale: string | null = null;
    if (ticket.blockedBy.length > 0 && writtenPlan(plan)) {
      try {
        stale = staleBlocker(plan, await blockersDoneAt(this.tracker, ticket));
      } catch (err) {
        // Freshness unknown: skip the ticket this time rather than build on a stale plan.
        log("WARNING", "build waits: blocker Done times unreadable", {
          ticket: ticket.key,
          error: String(err),
        });
        return null;
      }
    }
    if (stale) return (await this.underPlanCap(ticket)) ? { step: "plan", replanFor: stale } : null;
    if (plan.kind === "approved") return BUILD;
    if (plan.kind === "awaiting" || plan.kind === "planning") return null;
    if (!planRequired(policy, ticket)) return BUILD;
    if (plan.kind === "rejected") return null;
    return (await this.underPlanCap(ticket)) ? BUILD : null;
  }

  /** The timeline line for a re-plan; best-effort, as the plan run has already started. */
  private async noteReplan(ticket: Ticket, blocker: string): Promise<void> {
    try {
      await this.tracker.addComment(ticket.projectId, ticket.id, replanNote(blocker), "system");
    } catch (err) {
      log("WARNING", "re-plan note not written", { ticket: ticket.key, error: String(err) });
    }
  }

  /** Under MAX_PLAN_RUNS_PER_TICKET; a ticket at the cap is flagged. */
  private async underPlanCap(ticket: Ticket): Promise<boolean> {
    const plans = (await this.runStore.listForTicket(ticket.projectId, ticket.id)).filter(
      (r) => r.step === "plan" && wasDispatched(r),
    );
    if (plans.length >= MAX_PLAN_RUNS_PER_TICKET) {
      await this.flag(
        ticket,
        `Plan ran ${plans.length} times without an approved plan. Start it again from the ticket (your own start isn't capped), or set the project's plan approval to none.`,
        "build_cap",
      );
      return false;
    }
    return true;
  }

  /** Puts the ticket in Needs-you with the reason as a comment; the flag keeps it skipped. */
  private async flag(ticket: Ticket, reason: string, cause: NeedsYouCause): Promise<void> {
    await flagForAndy(this.tracker, ticket, cause, reason, this.now());
  }
}
