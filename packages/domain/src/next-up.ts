import {
  DIGEST_NEXT_UP_MAX,
  type DigestNextUpItem,
  type DispatchIdleReason,
  type FileLease,
  type PrCapBreakdown,
  type PrWait,
  type Project,
  type QuotaLevel,
  type QuotaStore,
  type Run,
  type RunStore,
  type Stage,
  type Ticket,
} from "@andy/contracts";
import { autoBuildSizeHold, sizeHoldText } from "./auto-build-size";
import { MAX_BUILD_RUNS_PER_TICKET, isAndysWork, unfinishedBlockers } from "./builds";
import {
  MAX_ACTIVE_RUNS_AT_WARN,
  MAX_ACTIVE_RUNS_GLOBAL,
  MAX_ACTIVE_RUNS_QUOTA_UNKNOWN,
  MAX_PRS_WAITING_PER_PROJECT,
  isInFlight,
  mayDispatch,
  wasDispatched,
} from "./dispatch-caps";
import { blockingRun, editingRuns } from "./dispatch-conflicts";
import { checkDor } from "./dor";
import { atLeaseCap, blockingLease, leasedPaths } from "./file-leases";
import { epicOf, withEpicOverrides } from "./overrides";
import { dispatchQuotaLevel, subscriptionQuotaLevels } from "./route-fallback";
import type { EffectiveRouting } from "./route-resolver";
import { isDispatchable } from "./worker";
import { keptPathsNote, keptTouches, touchesOnlyProtected } from "./protected-route";

/**
 * What the build dispatcher would take next (AI-385), as a dry run: the same checks, in the same
 * order, as `BuildDispatcher.dispatch`, over data already read. Pure: it starts, reserves and
 * writes nothing. `readySkip` is the dispatcher's own first filter; the rest reuses the pure
 * rules it calls (`mayDispatch`, `blockingRun`, `blockingLease`, `atLeaseCap`, `checkDor`,
 * `unfinishedBlockers`).
 *
 * Not checked here, since it needs a live call: a spend cap (found only when a task starts).
 */

/** Why the dispatcher passes over a Ready ticket before any read (`BuildDispatcher.dispatch`). */
export type ReadySkip =
  | "epic"
  | "andys_work"
  | "not_agent"
  | "archived"
  | "needs_you"
  | "size"
  | "protected_only"
  | "kept_paths";

/** The fields of a project the dispatcher's selection reads. */
export type DispatchProject = Pick<
  Project,
  | "id"
  | "key"
  | "autoBuild"
  | "buildEnabled"
  | "paused"
  | "runsAtOnce"
  | "defaultWorker"
  | "autoBuildMaxSize"
>;

/**
 * The dispatcher's first filter, in its order: an epic never runs (ADR-0058), Andy's own work
 * never builds, the worker must be an agent (ADR-0082), and an archived or Needs-you ticket waits, and so does one above the project's largest auto-build
 * size or with no size (AI-725). Unless Andy picked the worker, a ticket that touches only
 * protected paths (AI-832) or any kept path (AI-1035) waits for a session. Null: the ticket goes
 * on to the holds and reads.
 */
export function readySkip(
  ticket: Ticket,
  tickets: readonly Ticket[],
  project: Pick<Project, "id" | "defaultWorker"> & Partial<Pick<Project, "autoBuildMaxSize">>,
): ReadySkip | null {
  // AI-116: an epic's overrides hold its children too, unless a child has its own pick.
  const effective = withEpicOverrides(ticket, epicOf(ticket, tickets));
  if (ticket.type === "epic") return "epic";
  if (isAndysWork(effective)) return "andys_work";
  if (!isDispatchable(effective, project)) return "not_agent";
  if (ticket.archived) return "archived";
  if (ticket.needsAttention) return "needs_you";
  if (autoBuildSizeHold(ticket, project.autoBuildMaxSize)) return "size";
  // AI-832: refine routes these to a session; a ticket moved straight to Ready is caught here.
  // Andy's own pick of the agent still builds.
  if (!effective.overrides.assignee && touchesOnlyProtected(ticket.touches))
    return "protected_only";
  // AI-1035: a build can't edit a kept path, so its PR could never meet the criteria.
  if (!effective.overrides.assignee && keptTouches(ticket.touches).length > 0) return "kept_paths";
  return null;
}

/** What the dispatcher reads besides tickets: the same sources it asks before it starts. */
export interface DispatchFacts {
  /** An executor is configured on this instance (`RunService.canDispatch`). */
  canDispatch: boolean;
  /** Agent tasks in flight across all projects (`RunService.activeCounts`). */
  globalActive: number;
  /** The worst level of the subscriptions the project's routing dispatches on. */
  quotaLevel: QuotaLevel;
  /** The project's live file leases (AI-847), oldest first; absent: none read. */
  leases?: readonly FileLease[];
}

export interface NextUpInput {
  project: DispatchProject;
  /** Every ticket in the project (the snapshot). */
  tickets: readonly Ticket[];
  openQuestions: ReadonlyMap<string, number>;
  /** The project's agent tasks queued or running. */
  activeRuns: readonly Run[];
  /** Agent tasks already read per ticket id (newest first); a ticket missing here isn't read. */
  ticketRuns: ReadonlyMap<string, readonly Run[]>;
  /** Why a ticket waits on its milestone (`MilestoneHolds`), by ticket id; absent: it doesn't. */
  milestoneHolds: ReadonlyMap<string, string>;
  facts: DispatchFacts;
  /** What each in-review PR waits on (AI-1084); absent: the cap's idle line is count-only. */
  prWaits?: readonly PrWait[];
  now: Date;
}

export interface NextUp {
  items: DigestNextUpItem[];
  truncated: boolean;
  idle: string;
  /** AI-1084: the cap's parts when `idle` is the open-PR cap and the waits were read. */
  idleCap: PrCapBreakdown | null;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The idle reasons in plain words; the digest's exceptions use the same lines. */
export function idleText(
  reason: DispatchIdleReason,
  project: Pick<Project, "runsAtOnce">,
  cap?: PrCapBreakdown | null,
): string {
  switch (reason) {
    case "paused":
      return "Auto-build is paused";
    case "project_cap":
      return `Auto-build is at the project's dial (${plural(project.runsAtOnce, "agent task")} at once)`;
    case "global_cap":
      return `Auto-build is at the global cap (${MAX_ACTIVE_RUNS_GLOBAL} agent tasks at once across projects, ${MAX_ACTIVE_RUNS_QUOTA_UNKNOWN} until a run reports quota)`;
    case "prs_waiting_cap":
      return cap
        ? `Auto-build is idle: ${plural(cap.prs + cap.tasks, "open PR")} and tasks (${capParts(cap)})`
        : `Auto-build is idle: ${MAX_PRS_WAITING_PER_PROJECT} open PRs and agent tasks fill the cap`;
    case "quota_reserve":
      return "Auto-build is idle: quota is at the reserve";
    case "quota_warn":
      return `Auto-build is at the warn cap (${plural(MAX_ACTIVE_RUNS_AT_WARN, "agent task")} at once while quota is at warn)`;
    case "spend_cap":
      return "Auto-build is idle: a paid agent task would pass a spend cap";
  }
}

/** The cap's parts in plain words, zero parts left out. */
function capParts(cap: PrCapBreakdown): string {
  const parts = [
    cap.yourMerge > 0 && `${cap.yourMerge} wait${cap.yourMerge === 1 ? "s" : ""} for your merge`,
    cap.failing.length > 0 &&
      `${cap.failing.length} ${cap.failing.length === 1 ? "has" : "have"} failing checks`,
    cap.running > 0 && `${cap.running} ${cap.running === 1 ? "has" : "have"} checks running`,
    cap.other > 0 && `${cap.other} held for another reason`,
    cap.tasks > 0 && `${plural(cap.tasks, "task")} running`,
  ].filter((p): p is string => p !== false);
  return parts.join(", ");
}

function capBreakdown(
  tickets: readonly Ticket[],
  ticketRuns: ReadonlyMap<string, readonly Run[]>,
  waits: readonly PrWait[],
  tasks: number,
): PrCapBreakdown {
  const counted = new Set(
    tickets
      .filter(
        (t) =>
          t.stage === "ready_for_review" &&
          (ticketRuns.get(t.id) ?? []).some((r) => r.step === "build" && r.links.pullRequest),
      )
      .map((t) => t.key),
  );
  const seen = new Set<string>();
  const mine = waits.filter((w) => {
    if (!counted.has(w.ticketKey) || seen.has(w.ticketKey)) return false;
    seen.add(w.ticketKey);
    return true;
  });
  const yourMerge = mine.filter((w) => w.kind === "your_merge").length;
  const running = mine.filter((w) => w.kind === "checks_running").length;
  const failing = mine
    .filter((w) => w.kind === "checks_failed")
    .map((w) => ({ ticketKey: w.ticketKey, prNumber: w.prNumber, prUrl: w.prUrl }));
  return {
    prs: counted.size,
    yourMerge,
    running,
    other: Math.max(0, counted.size - yourMerge - running - failing.length),
    tasks,
    failing,
  };
}

const STAGE_TEXT: Record<Stage, string> = {
  backlog: "Backlog",
  ready: "Ready",
  in_progress: "In progress",
  ready_for_review: "Ready for review",
  verifying: "Verifying",
  done: "Done",
  cancelled: "Cancelled",
};

const named = (t: Pick<Ticket, "key" | "title">) => `${t.key}: ${t.title}`;

/**
 * The Ready tickets in the dispatcher's order (rank), up to `DIGEST_NEXT_UP_MAX`, each marked
 * starts now, next, or skipped with why; and one line on why nothing (more) starts now.
 */
export function nextUp(input: NextUpInput): NextUp {
  const { project, tickets, facts, now } = input;
  const byRef = new Map<string, Ticket>();
  for (const t of tickets) {
    byRef.set(t.key, t);
    byRef.set(t.id, t);
  }
  const ready = tickets
    .filter((t) => t.stage === "ready" && t.type !== "epic" && !t.archived)
    .sort((a, b) => a.rank.localeCompare(b.rank) || a.key.localeCompare(b.key));

  const off = gateOff(project, facts);
  const counts = {
    projectActive: input.activeRuns.filter(
      (r) => r.step !== "sync" && r.step !== "fix" && isInFlight(r, now),
    ).length,
    globalActive: facts.globalActive,
    prsWaiting: prsWaiting(tickets, input.ticketRuns),
    quotaLevel: facts.quotaLevel,
  };
  // Build runs in flight, plus the ones this dry run would start (ADR-0080).
  const inFlight = editingRuns(input.activeRuns, now);
  // AI-1002: the leases dispatch checks, plus one per ticket this dry run would start.
  const leases = [...(facts.leases ?? [])];
  const wouldStart = new Set<string>();
  let verdict = off ? null : mayDispatch(project, counts);

  const items: DigestNextUpItem[] = [];
  for (const ticket of ready.slice(0, DIGEST_NEXT_UP_MAX)) {
    const why = skipReason(ticket, input, byRef, { inFlight, leases, wouldStart });
    if (why !== null) {
      items.push({ ...label(ticket), status: "skipped", reason: why });
      continue;
    }
    const note = noteFor(ticket, input.ticketRuns);
    if (verdict !== "start") {
      items.push({ ...label(ticket), status: "next", reason: note });
      continue;
    }
    items.push({ ...label(ticket), status: "starts_now", reason: note });
    wouldStart.add(ticket.id);
    inFlight.push(dryRun(ticket, now));
    if (!leases.some((l) => l.ticketId === ticket.id)) {
      leases.push({
        ticketId: ticket.id,
        ticketKey: ticket.key,
        paths: [...ticket.touches],
        takenAt: now.toISOString(),
      });
    }
    counts.projectActive += 1;
    counts.globalActive += 1;
    verdict = mayDispatch(project, counts);
  }

  const idleCap =
    !off && verdict === "prs_waiting_cap" && input.prWaits
      ? capBreakdown(
          tickets,
          input.ticketRuns,
          input.prWaits,
          counts.projectActive - wouldStart.size,
        )
      : null;
  return {
    items,
    truncated: ready.length > DIGEST_NEXT_UP_MAX,
    idle: idleLine(
      off,
      verdict,
      project,
      { ready: ready.length, started: wouldStart.size },
      idleCap,
    ),
    idleCap,
  };
}

/**
 * How the item starts, and what the dry run couldn't check: a ticket's agent tasks are read only
 * when it changed in the window (no reads per ticket here), so for the rest the build-run cap is
 * unchecked. The dispatcher flags a ticket at that cap Needs-you on its first refusal.
 */
function noteFor(ticket: Ticket, ticketRuns: ReadonlyMap<string, readonly Run[]>): string | null {
  return ticketRuns.has(ticket.id)
    ? null
    : "Build-run cap not checked: its agent tasks weren't read";
}

/** Why nothing starts on its own before any cap is asked, or null when dispatch runs. */
function gateOff(project: DispatchProject, facts: DispatchFacts): string | null {
  if (!facts.canDispatch) return "Nothing starts on its own: GitHub isn't connected here";
  if (!project.buildEnabled) return "Nothing starts on its own: builds are off for this project";
  if (!project.autoBuild) {
    return "Nothing starts on its own: auto-build is off, so Andy starts each build";
  }
  return null;
}

function idleLine(
  off: string | null,
  verdict: "start" | DispatchIdleReason | null,
  project: DispatchProject,
  count: { ready: number; started: number },
  cap: PrCapBreakdown | null,
): string {
  const { ready: readyCount, started } = count;
  if (off) return off;
  if (verdict !== null && verdict !== "start") {
    const why = idleText(verdict, project, cap);
    return started > 0 ? `${plural(started, "ticket")} would start; then: ${why}` : why;
  }
  if (readyCount === 0) return "Nothing more starts: no ticket is in Ready";
  return started > 0
    ? `${plural(started, "ticket")} would start; no other Ready ticket can start now`
    : "Nothing starts: no Ready ticket can start now (see why each is skipped)";
}

/** The dispatcher's skips, in its order, as one plain sentence; null when it would take it. */
function skipReason(
  ticket: Ticket,
  input: NextUpInput,
  byRef: ReadonlyMap<string, Ticket>,
  dry: {
    /** Build runs in flight plus the ones this dry run would start. */
    inFlight: readonly Run[];
    /** Held leases plus the ones this dry run's starts would take. */
    leases: readonly FileLease[];
    wouldStart: ReadonlySet<string>;
  },
): string | null {
  const { project, tickets } = input;
  const { inFlight, leases, wouldStart } = dry;
  const first = readySkip(ticket, tickets, project);
  if (first) return readySkipText(first, ticket, project);

  const hold = input.milestoneHolds.get(ticket.id);
  if (hold) return hold;

  const blocker = blockingRun(ticket, inFlight);
  if (blocker) {
    const other = blocker.ticketId ? byRef.get(blocker.ticketId) : undefined;
    const who = other ? named(other) : "an agent task";
    const when = other && wouldStart.has(other.id) ? "which would start first" : "building now";
    return `Its files overlap ${who}, ${when}`;
  }

  // AI-1002: the dispatcher's lease checks, in its order, naming the holder and its paths.
  const lease = blockingLease(ticket, leases);
  if (lease) {
    const other = byRef.get(lease.ticketId) ?? byRef.get(lease.ticketKey);
    const who = other ? named(other) : lease.ticketKey;
    const when = wouldStart.has(lease.ticketId)
      ? "which would start first"
      : "whose PR is open or build is running";
    return `Its files overlap the file lease ${who} holds on ${leasedPaths(lease.paths)}, ${when}`;
  }
  if (atLeaseCap(ticket.id, leases)) {
    return `The project holds ${leases.length} file leases, the most it may: waits for a PR to merge or close`;
  }

  const dor = checkDor(ticket, input.openQuestions.get(ticket.id) ?? 0);
  if (!dor.met) return `Ready checklist not met: ${dor.missing.join(", ")}`;

  const stages = new Map<string, Stage>();
  for (const ref of ticket.blockedBy) {
    const t = byRef.get(ref);
    if (t) stages.set(ref, t.stage);
  }
  const open = unfinishedBlockers(ticket, stages);
  if (open.length > 0) {
    const names = open.map((ref) => {
      const t = byRef.get(ref);
      return t ? `${named(t)} (${STAGE_TEXT[t.stage]})` : `${ref} (not in this project's tickets)`;
    });
    return `Blocked by ${names.join("; ")}`;
  }

  const runs = input.ticketRuns.get(ticket.id);
  const builds = runs?.filter((r) => r.step === "build" && wasDispatched(r)).length ?? 0;
  if (builds >= MAX_BUILD_RUNS_PER_TICKET) {
    return `Build ran ${builds} times without a merged change: waits for Andy to start it again`;
  }
  return null;
}

function readySkipText(
  skip: ReadySkip,
  ticket: Ticket,
  project: Partial<Pick<Project, "autoBuildMaxSize">>,
): string {
  switch (skip) {
    case "epic":
      return "An epic never builds";
    case "andys_work":
      return "Assigned to Andy: he does it himself";
    case "not_agent":
      return "Its worker isn't an agent";
    case "archived":
      return "Archived";
    case "needs_you":
      return "Waits on Andy (Needs-you)";
    case "protected_only":
      return "Every file it changes is protected: a session must do it";
    case "kept_paths":
      return keptPathsNote(keptTouches(ticket.touches));
    case "size": {
      const text = sizeHoldText(ticket, project.autoBuildMaxSize) ?? "auto-build skips it";
      return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
    }
  }
}

/** Open PRs the system opened in the project, as the dispatcher counts them for its cap. */
function prsWaiting(
  tickets: readonly Ticket[],
  ticketRuns: ReadonlyMap<string, readonly Run[]>,
): number {
  return tickets.filter(
    (t) =>
      t.stage === "ready_for_review" &&
      (ticketRuns.get(t.id) ?? []).some((r) => r.step === "build" && r.links.pullRequest),
  ).length;
}

/** A stand-in for a build the dry run would start: only what the overlap check reads. */
function dryRun(ticket: Ticket, now: Date): Run {
  return {
    id: `dry-run:${ticket.id}`,
    ticketId: ticket.id,
    step: "build",
    status: "queued",
    touches: [...ticket.touches],
    deadline: null,
    createdAt: now.toISOString(),
  } as unknown as Run;
}

const label = (t: Pick<Ticket, "key" | "title">) => ({ ticketKey: t.key, title: t.title });

/**
 * Reads `DispatchFacts` from the sources the dispatcher asks: the executor, agent tasks in flight everywhere (`isInFlight`, as `RunService.activeCounts` counts them), and
 * quota under the project's routing. Reads only. The caller passes what it already read (every
 * project, this project's active tasks), so only the other projects' active tasks are read.
 */
export class DispatchFactsReader {
  constructor(
    private readonly runs: {
      readonly canDispatch: boolean;
      routingOf(projectId: string): Promise<EffectiveRouting>;
      /** AI-847: the project's live file leases; absent: none are kept. */
      heldLeases?(projectId: string): Promise<FileLease[]>;
    },
    private readonly runStore: Pick<RunStore, "listActive">,
    private readonly quota: Pick<QuotaStore, "latest"> | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async facts(
    projectId: string,
    known: {
      projects: readonly Pick<Project, "id">[];
      active: readonly Run[];
      /** The leases when the caller already read them (In flight lists them too). */
      leases?: readonly FileLease[];
    },
  ): Promise<DispatchFacts> {
    const others = known.projects.filter((p) => p.id !== projectId);
    const [routing, elsewhere, leases] = await Promise.all([
      this.runs.routingOf(projectId),
      Promise.all(others.map((p) => this.runStore.listActive(p.id))),
      known.leases ?? this.runs.heldLeases?.(projectId) ?? [],
    ]);
    const now = this.now();
    const levels = await subscriptionQuotaLevels(this.quota, routing, now);
    return {
      canDispatch: this.runs.canDispatch,
      globalActive: [...known.active, ...elsewhere.flat()].filter((r) => isInFlight(r, now)).length,
      quotaLevel: dispatchQuotaLevel(levels, routing.providers),
      leases,
    };
  }
}
