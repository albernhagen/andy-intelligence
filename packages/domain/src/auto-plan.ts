import {
  AUTO_PLAN_LIMITS,
  WorkTrackerError,
  type AutoPlanState,
  type AutoPlanSweepResult,
  type AutoPlanTarget,
  type Milestone,
  type Project,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { coveringEpics } from "./epic-coverage";
import { milestoneDone, milestoneEpics } from "./milestones";

/**
 * Auto-plan (AI-546, ADR-0209): planning chains itself once Andy approves. A sweep finds, in the
 * project's current milestones (the first approved one that isn't done with milestones in order,
 * else every approved one that isn't done, roadmap order):
 * an epic with no tickets and no breakdown → draft its tickets (a breakdown). A milestone with no
 * epics gets none drafted: the milestone interview that drafted them was removed (AI-959), and
 * Plan this change creates milestones with their epics.
 * Each start is claimed on the project first (`autoPlanState`, a guarded write, so two sweeps
 * never start the same draft), at most once per draft per 24 hours, at most
 * `AUTO_PLAN_LIMITS.perDay` a project per rolling 24 hours and `perSweep` per sweep (ADR-0191:
 * automatic spend needs a cap). A start refused before any model call (`AutoPlanRefused`: a dial,
 * chat off) gives its claim back; any other failure keeps it.
 * When the cap holds drafts back, `held` says so and the inbox lists them as manual steps.
 * AI-817: an epic whose Done-when lines the milestone's other open epics already cover is not
 * drafted (`covered` names them); a partly covered one is, and its draft reads those epics.
 * Drafts wait in Needs-you; nothing is created before Andy approves.
 */

/**
 * A start refused before any model call (a dial, chat off, paused, a rule): the sweep gives its
 * claim back so a later sweep may try. Any other failure keeps the claim, so a draft that may
 * have spent is tried at most once a day and still counts toward the cap.
 */
export class AutoPlanRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutoPlanRefused";
  }
}

export interface AutoPlanCandidate {
  target: AutoPlanTarget;
  label: string;
  kind: "breakdown";
  /** The epic's id. */
  id: string;
  /** AI-817: open epics in its milestone that already cover its Done when; null: draft it. */
  coveredBy: string[] | null;
}

/** The milestones auto-plan drafts for now, in roadmap order. */
export function currentMilestones<
  M extends Pick<Milestone, "id" | "name" | "status" | "order" | "markedDone">,
>(milestones: readonly M[], tickets: readonly Ticket[], inOrder: boolean): M[] {
  const open = [...milestones]
    .sort((a, b) => a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    .filter((m) => m.status === "approved" && !milestoneDone(m, milestoneEpics(tickets, m.id)));
  return inOrder ? open.slice(0, 1) : open;
}

/** Drops starts older than the window. */
export function autoPlanStarts(state: AutoPlanState | null, now: Date): AutoPlanState["starts"] {
  const since = now.getTime() - AUTO_PLAN_LIMITS.windowMs;
  return (state?.starts ?? []).filter((s) => Date.parse(s.at) > since);
}

/**
 * The inbox notice: drafts the daily cap held back, and when the oldest start leaves the
 * window. Null when nothing is held, or the hold is older than a day.
 */
export function autoPlanHold(
  project: Pick<Project, "autoPlan" | "autoPlanState">,
  now: Date,
): { waiting: number; resumesAt: string } | null {
  const held = project.autoPlanState?.held;
  if (!project.autoPlan || !held) return null;
  if (Date.parse(held.at) <= now.getTime() - AUTO_PLAN_LIMITS.windowMs) return null;
  const oldest = autoPlanStarts(project.autoPlanState, now)[0];
  const resumesAt = oldest
    ? new Date(Date.parse(oldest.at) + AUTO_PLAN_LIMITS.windowMs).toISOString()
    : now.toISOString();
  return { waiting: held.waiting, resumesAt };
}

/**
 * Projects whose epics auto-plan drafts on its own (on, its daily cap not holding drafts back):
 * their epics to break down are no manual task, so the inbox neither lists nor counts them.
 */
export function autoPlannedProjectIds(
  projects: readonly Pick<Project, "id" | "autoPlan" | "autoPlanState">[],
  now: Date,
): Set<string> {
  return new Set(projects.filter((p) => p.autoPlan && !autoPlanHold(p, now)).map((p) => p.id));
}

export interface AutoPlanPorts {
  tracker: Pick<WorkTracker, "getProject" | "listTickets" | "updateProject">;
  milestones: { list(projectId: string): Promise<Milestone[]> };
  /** Whether the epic has a breakdown record (waiting, approved or sent back). */
  hasBreakdown(projectId: string, epicId: string): Promise<boolean>;
  /** Starts drafting the epic's tickets; throws (`AutoPlanRefused` before any spend) when it can't. */
  startBreakdown(projectId: string, epicId: string): Promise<void>;
  now(): Date;
}

const same = (a: AutoPlanState | null, b: AutoPlanState | null) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

export class AutoPlan {
  /** Projects with a sweep running on this instance: a second one answers busy. */
  private readonly busy = new Set<string>();

  constructor(private readonly ports: AutoPlanPorts) {}

  /** The drafts auto-plan would start now, before the cap and dedupe. */
  async candidates(project: Project): Promise<AutoPlanCandidate[]> {
    const { ports } = this;
    const [milestones, tickets] = await Promise.all([
      ports.milestones.list(project.id),
      ports.tracker.listTickets(project.id, { archived: false }),
    ]);
    const out: AutoPlanCandidate[] = [];
    for (const m of currentMilestones(milestones, tickets, project.milestonesInOrder)) {
      for (const epic of milestoneEpics(tickets, m.id)) {
        if (epic.stage === "done") continue;
        const hasTickets = tickets.some((t) => t.parentId === epic.id && t.stage !== "cancelled");
        if (hasTickets || (await ports.hasBreakdown(project.id, epic.id))) continue;
        out.push({
          target: `breakdown:${epic.id}`,
          label: `tickets for ${epic.key}: ${epic.title}`,
          kind: "breakdown",
          id: epic.id,
          coveredBy: coveringEpics(epic, tickets),
        });
      }
    }
    return out;
  }

  /** One pass over a project. Never throws for a refused start; it's in `failed`. */
  async sweep(projectId: string): Promise<AutoPlanSweepResult> {
    const result: AutoPlanSweepResult = {
      skipped: null,
      started: [],
      failed: [],
      held: 0,
      covered: [],
    };
    if (this.busy.has(projectId)) return { ...result, skipped: "busy" };
    this.busy.add(projectId);
    try {
      const project = await this.ports.tracker.getProject(projectId);
      if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
      if (!project.autoPlan) return { ...result, skipped: "off" };
      if (project.paused) return { ...result, skipped: "paused" };
      const now = this.ports.now();
      const starts = autoPlanStarts(project.autoPlanState, now);
      const candidates = await this.candidates(project);
      for (const c of candidates) {
        if (c.coveredBy) result.covered.push({ target: c.target, label: c.label, by: c.coveredBy });
      }
      const fresh = candidates.filter(
        (c) => !c.coveredBy && !starts.some((s) => s.target === c.target),
      );
      const room = Math.max(0, AUTO_PLAN_LIMITS.perDay - starts.length);
      result.held = Math.max(0, fresh.length - room);
      let state: AutoPlanState | null = project.autoPlanState;
      for (const c of fresh.slice(0, Math.min(room, AUTO_PLAN_LIMITS.perSweep))) {
        const claimed = await this.claim(projectId, state, c.target);
        if (!claimed) break; // another sweep wrote first: it carries on from here
        state = claimed;
        try {
          await this.ports.startBreakdown(projectId, c.id);
          result.started.push({ target: c.target, label: c.label });
        } catch (err) {
          result.failed.push({ target: c.target, label: c.label, reason: reasonOf(err) });
          if (err instanceof AutoPlanRefused) state = await this.release(projectId, c.target);
        }
      }
      await this.recordHold(projectId, result.held);
      log(projectId, result);
      return result;
    } finally {
      this.busy.delete(projectId);
    }
  }

  /** Adds `target` to the starts if the stored state is still `read`; null when it changed. */
  private async claim(
    projectId: string,
    read: AutoPlanState | null,
    target: AutoPlanTarget,
  ): Promise<AutoPlanState | null> {
    const now = this.ports.now();
    const next: AutoPlanState = {
      starts: [...autoPlanStarts(read, now), { target, at: now.toISOString() }],
      held: read?.held ?? null,
    };
    try {
      const updated = await this.ports.tracker.updateProject(
        projectId,
        { autoPlanState: next },
        (current) => same(current.autoPlanState, read),
      );
      return updated.autoPlanState;
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") return null;
      throw err;
    }
  }

  /** Gives a refused start's claim back, so a later sweep may try it. */
  private async release(projectId: string, target: AutoPlanTarget): Promise<AutoPlanState | null> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const project = await this.ports.tracker.getProject(projectId);
      const read = project?.autoPlanState ?? null;
      if (!read) return null;
      const next = { ...read, starts: read.starts.filter((s) => s.target !== target) };
      try {
        return (
          await this.ports.tracker.updateProject(projectId, { autoPlanState: next }, (current) =>
            same(current.autoPlanState, read),
          )
        ).autoPlanState;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
    return null;
  }

  /** Sets or clears `held`; writes only when it changes. */
  private async recordHold(projectId: string, waiting: number): Promise<void> {
    const project = await this.ports.tracker.getProject(projectId);
    if (!project) return;
    const read = project.autoPlanState;
    const held = read?.held ?? null;
    if (waiting === 0 && held === null) return;
    if (waiting > 0 && held?.waiting === waiting) return;
    const next: AutoPlanState = {
      starts: read?.starts ?? [],
      held: waiting > 0 ? { at: held?.at ?? this.ports.now().toISOString(), waiting } : null,
    };
    try {
      await this.ports.tracker.updateProject(projectId, { autoPlanState: next }, (current) =>
        same(current.autoPlanState, read),
      );
    } catch (err) {
      // Another sweep wrote meanwhile; its own pass records the hold.
      if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
    }
  }
}

function log(projectId: string, result: AutoPlanSweepResult) {
  // A covered epic alone logs nothing: it is skipped the same way on every sweep.
  if (result.started.length + result.failed.length + result.held === 0) return;
  console.log(
    JSON.stringify({
      severity: result.failed.length > 0 ? "WARNING" : "INFO",
      message: "auto-plan sweep",
      component: "auto-plan",
      projectId,
      started: result.started.map((s) => s.target),
      failed: result.failed.map((f) => ({ target: f.target, reason: f.reason })),
      held: result.held,
      covered: result.covered.map((c) => ({ target: c.target, by: c.by })),
    }),
  );
}
