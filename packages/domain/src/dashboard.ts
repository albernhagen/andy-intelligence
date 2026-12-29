import {
  CHANGE_RECORD_LIMITS,
  FACTORY_TREND_WEEKS,
  DASHBOARD_DEFAULT_WEEKS,
  DASHBOARD_MAX_WEEKS,
  SCORER_PASS_RATE_RUNS_MAX,
  Stage,
  notFound,
  type CodeHostCallDay,
  type ChangeRecord,
  type ChangeRecordStore,
  type CodeHostCallDayStore,
  type Dashboard,
  type DashboardUsageDay,
  type DashboardFigure,
  type ProjectIdle,
  type DashboardRun,
  type DashboardWeek,
  type Project,
  type ProjectDashboard,
  type RunStore,
  type ScorerPassRates,
  type StoredRunDay,
  type Ticket,
  type TicketEvent,
  type WorkTracker,
} from "@andy/contracts";
import { round, sumRunDays, type DashboardRunDays } from "./dashboard-days";
import { factoryTrend } from "./dashboard-factory";
import { weekOutcomes } from "./dashboard-outcomes";
import { gradedReadFrom, gradedRuns, scorerPassRates, type GradedRun } from "./dashboard-scorers";
import type { DashboardStageMoves } from "./dashboard-stage-moves";
import { sumUsage, usageDays, usageFigures } from "./dashboard-usage";
import type { ProjectReadCache } from "./project-versions";
import {
  MAX_LATEST_MERGES_READ,
  projectIdle,
  type ProjectActivityReads,
} from "./project-stall-reads";
import { ProjectTickets } from "./ticket-snapshots";

/**
 * Dashboards data (AI-102, ADR-0045, ADR-0020): delivery and cost per week. Ticket figures are
 * computed on read from the tickets and their stored stage moves (AI-625, ADR-0228:
 * `dashboard-stage-moves.ts`); agent-task figures from stored daily records (AI-624, ADR-0227:
 * `dashboard-days.ts`). `dashboardFigures` is pure; `DashboardReader` gathers its data under the
 * caps and says which figures they truncated.
 */

/** Projects the all-projects dashboard covers (ADR-0028), by key. */
export const MAX_DASHBOARD_PROJECTS = 20;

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
  const partial = new Set(data.partial);

  const weeks: DashboardWeek[] = starts.map((start, i) => {
    const end = ends[i]!;
    const inWeek = (iso: string) => weekOf(iso) === i;
    const startIso = new Date(start).toISOString();
    const weekDays = data.runDays.filter(
      (d) => Date.parse(d.day) >= start && Date.parse(d.day) < start + WEEK_MS,
    );
    const tasks = sumRunDays(weekDays);
    const weekMoves: TicketEvent[] = [];
    const leadTimes: number[] = [];
    let reworks = 0;
    for (const [ticketId, events] of data.ticketEvents) {
      // ADR-0164: an epic's moves are its tickets' moves, so they'd count twice.
      if (ticketsById.get(ticketId)?.type === "epic") continue;
      const moves = events.filter((e) => e.kind === "stage_changed");
      for (const e of moves) {
        if (!inWeek(e.createdAt)) continue;
        weekMoves.push(e);
        if (e.data.from === "ready_for_review" && e.data.to === "in_progress") reworks++;
        if (e.data.to === "done") {
          const hours = leadTimeHours(moves, e);
          if (hours !== null) leadTimes.push(hours);
        }
      }
    }
    const { green, known } = tasks.ciGreenFirstTry;
    const median = percentile(leadTimes, 0.5);
    // AI-1198: bugs made this week whose source ticket was Done when the bug was made.
    const bugsFromMerged = data.tickets.filter((t) => {
      if (t.type !== "bug" || !t.sourceTicketId || !inWeek(t.createdAt)) return false;
      const source = ticketsById.get(t.sourceTicketId);
      return source !== undefined && stageAt(data, source, t.createdAt) === "done";
    }).length;
    return {
      start: startIso,
      end: new Date(end).toISOString(),
      ticketsByStage: stageCounts(data, new Date(end).toISOString()),
      leadTimeHours: {
        median,
        p90: percentile(leadTimes, 0.9),
        count: leadTimes.length,
      },
      reworks,
      ciGreenFirstTry: { green, known, rate: known === 0 ? null : round(green / known, 3) },
      reviewBlockers: tasks.reviewBlockers,
      cost: tasks.cost,
      byStep: tasks.byStep,
      bySize: tasks.bySize,
      outcomes: weekOutcomes({
        days: weekDays,
        daysComplete: !partial.has("cost"),
        moves: weekMoves,
        movesComplete: !partial.has("leadTime"),
        fixTasks: tasks.byStep.find((s) => s.step === "fix")?.runs ?? 0,
        costUsd: tasks.cost.estimatedCostUsd,
        readyToDoneMedian: median,
        bugsFromMerged,
      }),
    };
  });

  return {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    weeks,
    expensiveRuns: expensiveRuns(data.runDays, ticketsById),
    partial: [...partial],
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

/** Tickets per stage at `at` (`stageAt`). */
function stageCounts(data: DashboardData, at: string): Record<Stage, number> {
  const counts = Object.fromEntries(Stage.options.map((s) => [s, 0])) as Record<Stage, number>;
  for (const ticket of data.tickets) {
    // ADR-0164: an epic's stage follows its tickets, so counting it would count them twice.
    if (ticket.createdAt > at || ticket.type === "epic") continue;
    const stage = stageAt(data, ticket, at);
    if (stage) counts[stage]++;
  }
  return counts;
}

/**
 * A ticket's stage at `at`. With no history read it hasn't changed since the window began, so
 * its current stage held all along; with history, its stage moves are replayed.
 */
function stageAt(data: DashboardData, ticket: Ticket, at: string): Stage | null {
  const moves = (data.ticketEvents.get(ticket.id) ?? []).filter((e) => e.kind === "stage_changed");
  let stage = moves.length > 0 ? asStage(moves[0]!.data.from) : ticket.stage;
  for (const e of moves) if (e.createdAt <= at) stage = asStage(e.data.to) ?? stage;
  return stage;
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

/**
 * A cached dashboard's name: its weeks and first day. The window ends now, but the figures are
 * per day and week, so an answer a few minutes old (the cache's age cap) shows the same.
 */
function viewKey(window: DashboardWindow): string {
  return `dashboard:${window.weeks}:${window.from.toISOString()}:factory`;
}

/**
 * One project's data over the window and the factory trend's 12 weeks, and its usage. `graded`:
 * the window's ended tasks with scorer grades (AI-1258); null with no run store. `gradedFrom`:
 * when that read was cut, the time from which every task was read.
 */
type ReadData = DashboardData & {
  usage: DashboardUsageDay[];
  graded: GradedRun[] | null;
  gradedFrom: string | null;
};

/** AI-1258: the scorer pass rates of `graded` over the window; null with no run store. */
const scorers = (
  window: DashboardWindow,
  graded: readonly GradedRun[] | null,
  tickets: readonly Ticket[],
  readFrom: string | null,
): ScorerPassRates | null => (graded ? scorerPassRates(window, graded, tickets, readFrom) : null);

/** The later of two cut points: a week counts as read only when every project read all of it. */
const laterCut = (a: string | null, b: string | null) =>
  a === null ? b : b === null || a > b ? a : b;

/** The data narrowed to `window`: only its days' records (expensive runs aren't filtered by week). */
const within = (window: DashboardWindow, data: DashboardData): DashboardData => {
  const from = window.from.toISOString();
  return { ...data, runDays: data.runDays.filter((d) => d.day >= from) };
};

/** Gathers one project's dashboard data, or every project's, under the read caps. */
export class DashboardReader {
  constructor(
    private readonly tracker: WorkTracker,
    /** AI-624: the stored weekly agent-task figures. */
    private readonly runDays: Pick<DashboardRunDays, "forDays">,
    /** AI-625: changed tickets' stage moves, cached and stored. */
    private readonly stageMoves: Pick<DashboardStageMoves, "forTickets">,
    /** AI-318: the project's tickets through the snapshot, so a call reads only what changed. */
    private readonly tickets: ProjectTickets = new ProjectTickets(tracker),
    private readonly options: {
      /**
       * AI-710: figures kept per project counter (all projects: the all-projects counter, per
       * caller), so a repeat call with nothing changed reads one document. Absent: every call reads.
       */
      cache?: Pick<ProjectReadCache, "get" | "allProjects"> | undefined;
      /** AI-1060: code host calls per project and day; absent reads as none made. */
      calls?: Pick<CodeHostCallDayStore, "list"> | null | undefined;
      /** AI-1064: runs and merges for each project's last merge and idle reason. Absent: none listed. */
      activity?: ProjectActivityReads | undefined;
      /** AI-942: change records for the factory trend's improvements. Absent: none listed. */
      changeRecords?: Pick<ChangeRecordStore, "listForSource"> | null | undefined;
      /** AI-1258: ended agent tasks for the scorer pass rates. Absent: `scorers` is null. */
      runs?: Pick<RunStore, "listEndedBetween"> | null | undefined;
    } = {},
  ) {}

  /** A project's (null: the platform's) code host calls for `days`; null when unreadable. */
  private async callDays(
    projectId: string | null,
    days: readonly string[],
  ): Promise<CodeHostCallDay[] | null> {
    const { calls } = this.options;
    if (!calls) return [];
    try {
      return await calls.list(projectId, days);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "code host call days not read; usage shows partial",
          component: "dashboard",
          projectId,
          error: String(err),
        }),
      );
      return null;
    }
  }

  /** A project's change records (AI-941); none when not configured or unreadable. */
  private async changeRecords(projectId: string): Promise<ChangeRecord[]> {
    const { changeRecords } = this.options;
    if (!changeRecords) return [];
    try {
      return await changeRecords.listForSource(projectId, CHANGE_RECORD_LIMITS.listed);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "change records not read; the factory trend lists no improvements",
          component: "dashboard",
          projectId,
          error: String(err),
        }),
      );
      return [];
    }
  }

  /**
   * AI-1258: the project's ended tasks with grades in the window, at most
   * `SCORER_PASS_RATE_RUNS_MAX` read across every project (the store filters by project after
   * the cap, ADR-0081); `complete` false when cut or unreadable, and `readFrom` then the time
   * from which every task was read (the window's end when unreadable). Null: no run store.
   */
  private async graded(
    projectId: string,
    window: DashboardWindow,
  ): Promise<{ graded: GradedRun[]; complete: boolean; readFrom: string | null } | null> {
    const { runs } = this.options;
    if (!runs) return null;
    try {
      const read = await runs.listEndedBetween(
        projectId,
        window.from.toISOString(),
        window.to.toISOString(),
        SCORER_PASS_RATE_RUNS_MAX,
      );
      return {
        graded: gradedRuns(read.runs),
        complete: read.complete,
        readFrom: gradedReadFrom(read.runs, read.complete, window.to.toISOString()),
      };
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "ended agent tasks not read; scorer pass rates show partial",
          component: "dashboard",
          projectId,
          error: String(err),
        }),
      );
      return { graded: [], complete: false, readFrom: window.to.toISOString() };
    }
  }

  /** AI-942: the factory trend over its 12 weeks from data read for both windows. */
  private factory(window: DashboardWindow, data: DashboardData, improvements: ChangeRecord[]) {
    const trend = dashboardWindow(window.to, FACTORY_TREND_WEEKS);
    return factoryTrend({
      weeks: dashboardFigures(trend, within(trend, data)).weeks,
      to: window.to,
      runDays: data.runDays,
      tickets: data.tickets,
      ticketEvents: data.ticketEvents,
      improvements,
    });
  }

  async project(projectId: string, window: DashboardWindow): Promise<ProjectDashboard> {
    const load = async () => {
      const project = await this.tracker.getProject(projectId);
      if (!project) throw notFound("project", projectId);
      const [data, records] = await Promise.all([
        this.read(project, window),
        this.changeRecords(project.id),
      ]);
      return {
        projectId: project.id,
        key: project.key,
        ...dashboardFigures(window, within(window, data)),
        usage: data.usage,
        scorers: scorers(window, data.graded, data.tickets, data.gradedFrom),
        // Only the project's own records measured on itself: the caller may read this project,
        // not necessarily another one a record measures.
        factory: this.factory(
          window,
          data,
          records.filter((r) => r.projectId === project.id),
        ),
      };
    };
    const { cache } = this.options;
    return cache ? cache.get(projectId, viewKey(window), load) : load();
  }

  /**
   * Projects are read one after another. `canRead` leaves out projects the caller may not read,
   * before the project cap (AI-295); `caller` names them, so a cached answer is only theirs.
   */
  async all(
    window: DashboardWindow,
    canRead: (projectId: string) => Promise<boolean>,
    caller: string,
  ): Promise<Dashboard> {
    const load = () => this.readAll(window, canRead);
    const { cache } = this.options;
    return cache ? cache.allProjects(`${viewKey(window)}\u0000${caller}`, load) : load();
  }

  private async readAll(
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
      graded: [] as GradedRun[],
      gradedFrom: null as string | null,
      partial: (covered.length < projects.length ? ["projects"] : []) as DashboardFigure[],
    };
    const { activity } = this.options;
    const merges = activity ? await activity.prs.listLatestMerged(MAX_LATEST_MERGES_READ) : null;
    const idle: ProjectIdle[] = [];
    const records: ChangeRecord[] = [];
    // AI-942: a record shows only when its measured project is one the caller reads.
    const readable = new Set(projects.map((p) => p.id));
    for (const project of covered) {
      const data = await this.read(project, window);
      records.push(
        ...(await this.changeRecords(project.id)).filter((r) => readable.has(r.projectId)),
      );
      if (activity && merges) {
        idle.push(await projectIdle(activity, project, data.tickets, merges, window.to));
      }
      perProject.push({
        projectId: project.id,
        key: project.key,
        ...dashboardFigures(window, within(window, data)),
        usage: data.usage,
        scorers: scorers(window, data.graded, data.tickets, data.gradedFrom),
        factory: null,
      });
      merged.tickets.push(...data.tickets);
      for (const [id, events] of data.ticketEvents) merged.ticketEvents.set(id, events);
      merged.runDays.push(...data.runDays);
      merged.graded.push(...(data.graded ?? []));
      merged.gradedFrom = laterCut(merged.gradedFrom, data.gradedFrom);
      merged.partial.push(...data.partial);
    }
    const days = usageDays(window.to);
    const platform = await this.callDays(null, days);
    if (platform === null) merged.partial.push("usage");
    return {
      ...dashboardFigures(window, within(window, merged)),
      usage: sumUsage(perProject.map((p) => p.usage)),
      scorers: this.options.runs
        ? scorers(window, merged.graded, merged.tickets, merged.gradedFrom)
        : null,
      factory: this.factory(window, merged, records),
      projects: perProject,
      platformUsage: usageFigures(days, [], platform ?? []),
      idle,
    };
  }

  /**
   * The project's data from the earliest of the window, the factory trend's 12 weeks (AI-942)
   * and the usage days; `within` narrows it to one window.
   */
  private async read(project: Project, window: DashboardWindow): Promise<ReadData> {
    const trend = dashboardWindow(window.to, FACTORY_TREND_WEEKS);
    const start = Math.min(window.from.getTime(), trend.from.getTime());
    const from = new Date(start).toISOString();
    // AI-1060: usage covers the last 14 days, which a 1-week window doesn't.
    const days = usageDays(window.to);
    const first = new Date(Math.min(start, ...days.map((d) => Date.parse(d))));
    const [tickets, runDays, calls, graded] = await Promise.all([
      this.tickets.list(project.id),
      this.runDays.forDays(project.id, first, window.to),
      this.callDays(project.id, days),
      this.graded(project.id, window),
    ]);
    // A ticket unchanged since the window began has no stage moves in it to replay.
    const changed = tickets
      .filter((t) => t.updatedAt >= from)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const moves = await this.stageMoves.forTickets(project.id, changed);
    return {
      tickets,
      ticketEvents: moves.moves,
      runDays: runDays.days.filter((d) => d.day >= from),
      partial: [
        ...partialFigures({ ticketsCapped: !moves.complete, runsCapped: !runDays.complete }),
        ...(calls === null || !runDays.complete ? (["usage"] as const) : []),
        ...(graded && !graded.complete ? (["scorers"] as const) : []),
      ],
      usage: usageFigures(days, runDays.days, calls ?? []),
      graded: graded?.graded ?? null,
      gradedFrom: graded?.readFrom ?? null,
    };
  }
}
