import {
  DASHBOARD_DEFAULT_WEEKS,
  DASHBOARD_MAX_WEEKS,
  Stage,
  notFound,
  type Dashboard,
  type DashboardFigure,
  type DashboardRun,
  type DashboardWeek,
  type Project,
  type ProjectDashboard,
  type StoredRunDay,
  type Ticket,
  type TicketEvent,
  type WorkTracker,
} from "@andy/contracts";
import { round, sumRunDays, type DashboardRunDays } from "./dashboard-days";
import { ProjectTickets, SNAPSHOT_FULL_READ_MS } from "./ticket-snapshots";

/**
 * Dashboards data (AI-102, ADR-0045, ADR-0020): delivery and cost per week. Ticket figures are
 * computed on read from stored tickets and ticket events; agent-task figures come from stored
 * weekly records (AI-624, ADR-0227: `dashboard-days.ts`). `dashboardFigures` is pure;
 * `DashboardReader` gathers its data under the caps below and says which figures they truncated.
 */

/** Ticket histories one project's dashboard reads (ADR-0028); the most recently changed first. */
export const MAX_DASHBOARD_TICKET_READS = 200;
/** Projects the all-projects dashboard covers (ADR-0028), by key. */
export const MAX_DASHBOARD_PROJECTS = 20;
/** Ticket histories kept per instance (ADR-0028); the least recently used goes first past it. */
export const MAX_CACHED_HISTORIES = 5_000;

const WEEK_MS = 7 * 24 * 3_600_000;
const HOUR_MS = 3_600_000;

export interface DashboardWindow {
  /** Monday 00:00 UTC of the first week. */
  from: Date;
  to: Date;
  weeks: number;
}

/** What the figures are computed from; for several projects, their data concatenated. */
export interface DashboardData {
  tickets: readonly Ticket[];
  /** History (oldest first) of the tickets that changed in the window, by ticket id. */
  ticketEvents: ReadonlyMap<string, readonly TicketEvent[]>;
  /** Stored agent-task records of the window's days (AI-624), of one project or several. */
  runDays: readonly StoredRunDay[];
  partial: readonly DashboardFigure[];
}

/** `weeks` (default 8, clamped to 1–26) whole UTC weeks, Monday first, the last ending now. */
export function dashboardWindow(now: Date, weeks?: number): DashboardWindow {
  const n = Math.min(
    DASHBOARD_MAX_WEEKS,
    Math.max(1, Math.floor(weeks ?? DASHBOARD_DEFAULT_WEEKS)),
  );
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const sinceMonday = (now.getUTCDay() + 6) % 7;
  const thisMonday = midnight - sinceMonday * 24 * HOUR_MS;
  return { from: new Date(thisMonday - (n - 1) * WEEK_MS), to: now, weeks: n };
}

/** Partial figures for each cap that was reached. */
export function partialFigures(caps: {
  ticketsCapped: boolean;
  runsCapped: boolean;
}): DashboardFigure[] {
  return [
    ...(caps.ticketsCapped ? (["ticketsByStage", "leadTime", "reworks"] as const) : []),
    ...(caps.runsCapped
      ? (["ciGreenFirstTry", "reviewBlockers", "cost", "expensiveRuns"] as const)
      : []),
  ];
}

/** The weekly figures and most expensive runs for a window. Pure: same data, same figures. */
export function dashboardFigures(
  window: DashboardWindow,
  data: DashboardData,
): Pick<ProjectDashboard, "from" | "to" | "weeks" | "expensiveRuns" | "partial"> {
  const starts = Array.from(
    { length: window.weeks },
    (_, i) => window.from.getTime() + i * WEEK_MS,
  );
  const ends = starts.map((s) => Math.min(s + WEEK_MS, window.to.getTime()));
  const weekOf = (iso: string): number | null => {
    const t = Date.parse(iso);
    if (Number.isNaN(t) || t < window.from.getTime() || t > window.to.getTime()) return null;
    return Math.min(window.weeks - 1, Math.floor((t - window.from.getTime()) / WEEK_MS));
  };

  const ticketsById = new Map(data.tickets.map((t) => [t.id, t]));

  const weeks: DashboardWeek[] = starts.map((start, i) => {
    const end = ends[i]!;
    const inWeek = (iso: string) => weekOf(iso) === i;
    const startIso = new Date(start).toISOString();
    const tasks = sumRunDays(
      data.runDays.filter((d) => Date.parse(d.day) >= start && Date.parse(d.day) < start + WEEK_MS),
    );
    const leadTimes: number[] = [];
    let reworks = 0;
    for (const [ticketId, events] of data.ticketEvents) {
      // ADR-0164: an epic's moves are its tickets' moves, so they'd count twice.
      if (ticketsById.get(ticketId)?.type === "epic") continue;
      const moves = events.filter((e) => e.kind === "stage_changed");
      for (const e of moves) {
        if (!inWeek(e.createdAt)) continue;
        if (e.data.from === "ready_for_review" && e.data.to === "in_progress") reworks++;
        if (e.data.to === "done") {
          const hours = leadTimeHours(moves, e);
          if (hours !== null) leadTimes.push(hours);
        }
      }
    }
    const { green, known } = tasks.ciGreenFirstTry;
    return {
      start: startIso,
      end: new Date(end).toISOString(),
      ticketsByStage: stageCounts(data, new Date(end).toISOString()),
      leadTimeHours: {
        median: percentile(leadTimes, 0.5),
        p90: percentile(leadTimes, 0.9),
        count: leadTimes.length,
      },
      reworks,
      ciGreenFirstTry: { green, known, rate: known === 0 ? null : round(green / known, 3) },
      reviewBlockers: tasks.reviewBlockers,
      cost: tasks.cost,
      byStep: tasks.byStep,
      bySize: tasks.bySize,
    };
  });

  return {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    weeks,
    expensiveRuns: expensiveRuns(data.runDays, ticketsById),
    partial: [...new Set(data.partial)],
  };
}

/**
 * Hours from the ticket's first move into Ready (or In progress, if it skipped Ready) since its
 * previous move into Done, to `done`; null when it entered neither in between. A re-opened
 * ticket so counts once per completion, each measured from its own start.
 */
function leadTimeHours(moves: readonly TicketEvent[], done: TicketEvent): number | null {
  const at = moves.indexOf(done);
  const previousDone = moves.slice(0, at).findLastIndex((e) => e.data.to === "done");
  const cycle = moves.slice(previousDone + 1, at);
  const started =
    cycle.find((e) => e.data.to === "ready") ?? cycle.find((e) => e.data.to === "in_progress");
  if (!started) return null;
  return round((Date.parse(done.createdAt) - Date.parse(started.createdAt)) / HOUR_MS, 1);
}

/**
 * Tickets per stage at `at`. A ticket with no history read hasn't changed since the window
 * began, so its current stage held all along; one with history replays its stage moves.
 */
function stageCounts(data: DashboardData, at: string): Record<Stage, number> {
  const counts = Object.fromEntries(Stage.options.map((s) => [s, 0])) as Record<Stage, number>;
  for (const ticket of data.tickets) {
    // ADR-0164: an epic's stage follows its tickets, so counting it would count them twice.
    if (ticket.createdAt > at || ticket.type === "epic") continue;
    const moves = (data.ticketEvents.get(ticket.id) ?? []).filter(
      (e) => e.kind === "stage_changed",
    );
    let stage = moves.length > 0 ? asStage(moves[0]!.data.from) : ticket.stage;
    for (const e of moves) if (e.createdAt <= at) stage = asStage(e.data.to) ?? stage;
    if (stage) counts[stage]++;
  }
  return counts;
}

function asStage(value: unknown): Stage | null {
  const parsed = Stage.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The window's costliest tasks across its weekly records, with their tickets' keys. */
function expensiveRuns(
  days: readonly StoredRunDay[],
  ticketsById: ReadonlyMap<string, Ticket>,
): DashboardRun[] {
  const keyOf = (id: string) => ticketsById.get(id)?.key;
  return sumRunDays(days).expensiveRuns.map(({ verifyTicketIds, ...r }) => ({
    ...r,
    ticketKey: (r.ticketId && keyOf(r.ticketId)) || null,
    verifyTicketKeys: verifyTicketIds.flatMap((id) => keyOf(id) ?? []),
  }));
}

/** Nearest-rank percentile; null for no samples. */
function percentile(samples: readonly number[], p: number): number | null {
  if (samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

/** Gathers one project's dashboard data, or every project's, under the read caps. */
export class DashboardReader {
  /**
   * Each ticket's stage moves, kept for its `updatedAt` (AI-318): a stage move always changes the
   * ticket, so an unchanged ticket's moves are still current and its history isn't read again.
   * Two writes in one millisecond share an `updatedAt`, so an entry is also read again once it is
   * `SNAPSHOT_FULL_READ_MS` old, as the snapshot itself is.
   */
  private readonly histories = new Map<
    string,
    { updatedAt: string; at: number; moves: TicketEvent[] }
  >();

  constructor(
    private readonly tracker: WorkTracker,
    /** AI-624: the stored weekly agent-task figures. */
    private readonly runDays: Pick<DashboardRunDays, "forDays">,
    /** AI-318: the project's tickets through the snapshot, so a call reads only what changed. */
    private readonly tickets: ProjectTickets = new ProjectTickets(tracker),
    private readonly now: () => number = Date.now,
  ) {}

  async project(projectId: string, window: DashboardWindow): Promise<ProjectDashboard> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const data = await this.read(project, window);
    return { projectId: project.id, key: project.key, ...dashboardFigures(window, data) };
  }

  /** Projects are read one after another. `canRead` leaves out projects the caller may not read, before the project cap (AI-295). */
  async all(
    window: DashboardWindow,
    canRead: (projectId: string) => Promise<boolean>,
  ): Promise<Dashboard> {
    const listed = (await this.tracker.listProjects()).sort((a, b) => a.key.localeCompare(b.key));
    const allowed = await Promise.all(listed.map((p) => canRead(p.id)));
    const projects = listed.filter((_, i) => allowed[i]);
    const covered = projects.slice(0, MAX_DASHBOARD_PROJECTS);
    const perProject: ProjectDashboard[] = [];
    const merged = {
      tickets: [] as Ticket[],
      ticketEvents: new Map<string, readonly TicketEvent[]>(),
      runDays: [] as StoredRunDay[],
      partial: (covered.length < projects.length ? ["projects"] : []) as DashboardFigure[],
    };
    for (const project of covered) {
      const data = await this.read(project, window);
      perProject.push({
        projectId: project.id,
        key: project.key,
        ...dashboardFigures(window, data),
      });
      merged.tickets.push(...data.tickets);
      for (const [id, events] of data.ticketEvents) merged.ticketEvents.set(id, events);
      merged.runDays.push(...data.runDays);
      merged.partial.push(...data.partial);
    }
    return { ...dashboardFigures(window, merged), projects: perProject };
  }

  private async read(project: Project, window: DashboardWindow): Promise<DashboardData> {
    const from = window.from.toISOString();
    const [tickets, runDays] = await Promise.all([
      this.tickets.list(project.id),
      this.runDays.forDays(project.id, window.from, window.to),
    ]);
    // A ticket unchanged since the window began has no stage moves in it to replay.
    const changed = tickets
      .filter((t) => t.updatedAt >= from)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const read = changed.slice(0, MAX_DASHBOARD_TICKET_READS);
    const histories = await Promise.all(
      read.map(async (t) => [t.id, await this.stageMoves(project.id, t)] as const),
    );
    return {
      tickets,
      ticketEvents: new Map(histories),
      runDays: runDays.days,
      partial: partialFigures({
        ticketsCapped: changed.length > read.length,
        runsCapped: !runDays.complete,
      }),
    };
  }

  /** The ticket's stage moves, oldest first: from the cache while its `updatedAt` is unchanged. */
  private async stageMoves(projectId: string, ticket: Ticket): Promise<TicketEvent[]> {
    const hit = this.histories.get(ticket.id);
    this.histories.delete(ticket.id);
    if (hit && hit.updatedAt === ticket.updatedAt && this.now() - hit.at < SNAPSHOT_FULL_READ_MS) {
      this.histories.set(ticket.id, hit);
      return hit.moves;
    }
    const moves = (await this.tracker.listEvents(projectId, ticket.id)).filter(
      (e) => e.kind === "stage_changed",
    );
    this.histories.set(ticket.id, { updatedAt: ticket.updatedAt, at: this.now(), moves });
    if (this.histories.size > MAX_CACHED_HISTORIES) {
      this.histories.delete(this.histories.keys().next().value!);
    }
    return moves;
  }
}
