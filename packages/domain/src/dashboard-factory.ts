import {
  FACTORY_DIRECTION_CHANGE,
  FACTORY_IMPROVEMENT_DAYS,
  FACTORY_IMPROVEMENTS_MAX,
  FACTORY_TREND_WEEKS,
  type ChangeRecord,
  type DashboardWeek,
  type FactoryDirection,
  type FactoryFigure,
  type FactoryTarget,
  type FactoryTrend,
  type StoredRunDay,
  type Ticket,
  type TicketEvent,
} from "@andy/contracts";
import { round } from "./dashboard-days";

/**
 * Is the factory getting better (AI-942)? Pure: from the 12-week figures `dashboardFigures`
 * already computes, the same window's stored day records and stage moves, and the change records
 * (AI-941) a reader gathered. Nothing is stored.
 */

const DAY_MS = 24 * 3_600_000;
const WEEK_MS = 7 * DAY_MS;

/**
 * The direction of a weekly series: the mean of its last half against the mean of its first half
 * (weeks with no value left out). Within `FACTORY_DIRECTION_CHANGE` of the first half is flat;
 * null when either half has no value. With a first half of 0, any rise counts as a change.
 */
export function factoryDirection(
  weeks: readonly (number | null)[],
  better: "higher" | "lower",
): FactoryDirection | null {
  const half = Math.floor(weeks.length / 2);
  const mean = (xs: readonly (number | null)[]) => {
    const known = xs.filter((x): x is number => x !== null);
    return known.length === 0 ? null : known.reduce((a, b) => a + b, 0) / known.length;
  };
  const early = mean(weeks.slice(0, half));
  const late = mean(weeks.slice(weeks.length - half));
  if (early === null || late === null || half === 0) return null;
  const change = early === 0 ? (late === 0 ? 0 : Infinity) : (late - early) / early;
  if (Math.abs(change) < FACTORY_DIRECTION_CHANGE) return "flat";
  return change > 0 === (better === "higher") ? "better" : "worse";
}

/**
 * The share of PRs green on CI at the first try the factory aims for (AI-1185, Andy, 2026-12-24).
 * The only figure with a target; the trend and the MCP dashboard both carry it from here.
 */
export const FACTORY_CI_FIRST_TRY_TARGET = 0.8;

/** A target against a series' latest value (the latest week with one); `met` null with none. */
export function factoryTarget(
  weeks: readonly (number | null)[],
  value: number,
  better: "higher" | "lower",
): FactoryTarget {
  const latest = [...weeks].reverse().find((v): v is number => v !== null);
  if (latest === undefined) return { value, met: null };
  return { value, met: better === "higher" ? latest >= value : latest <= value };
}

/** Moves into Done per week (epics left out, as in the dashboard's other figures). */
function doneMoves(
  weekStarts: readonly number[],
  tickets: readonly Pick<Ticket, "id" | "type">[],
  ticketEvents: ReadonlyMap<string, readonly TicketEvent[]>,
): number[] {
  const epics = new Set(tickets.filter((t) => t.type === "epic").map((t) => t.id));
  const counts = weekStarts.map(() => 0);
  for (const [ticketId, events] of ticketEvents) {
    if (epics.has(ticketId)) continue;
    for (const e of events) {
      if (e.kind !== "stage_changed" || e.data.to !== "done") continue;
      const t = Date.parse(e.createdAt);
      const i = weekStarts.findIndex((s) => t >= s && t < s + WEEK_MS);
      if (i >= 0) counts[i] = (counts[i] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * Needs-you raises per week (AI-1184): `fields_changed` events that set `needsAttention` to
 * true, as the stage-move reader returns them beside the moves. Epics' raises count: a flagged
 * epic asks Andy too.
 */
function raisesPerWeek(
  weekStarts: readonly number[],
  ticketEvents: ReadonlyMap<string, readonly TicketEvent[]>,
): number[] {
  const counts = weekStarts.map(() => 0);
  for (const events of ticketEvents.values()) {
    for (const e of events) {
      if (e.kind !== "fields_changed") continue;
      const diff = e.data.diff as Record<string, { to?: unknown } | undefined> | undefined;
      if (diff?.needsAttention?.to !== true) continue;
      const t = Date.parse(e.createdAt);
      const i = weekStarts.findIndex((s) => t >= s && t < s + WEEK_MS);
      if (i >= 0) counts[i] = (counts[i] ?? 0) + 1;
    }
  }
  return counts;
}

/** The improvements merged in the last 60 days, newest merge first, capped. */
export function recentImprovements(records: readonly ChangeRecord[], now: Date): ChangeRecord[] {
  const since = now.getTime() - FACTORY_IMPROVEMENT_DAYS * DAY_MS;
  const seen = new Set<string>();
  return [...records]
    .filter((r) => Date.parse(r.mergedAt) >= since)
    .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
    .filter((r) => {
      const key = `${r.sourceProjectId}/${r.id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, FACTORY_IMPROVEMENTS_MAX);
}

/**
 * The factory trend from the 12 weeks' figures (`weeks`, oldest first, as `dashboardFigures`
 * returns them for a 12-week window), that window's day records and stage moves, and the
 * improvements to list.
 */
export function factoryTrend(input: {
  weeks: readonly DashboardWeek[];
  to: Date;
  runDays: readonly StoredRunDay[];
  tickets: readonly Pick<Ticket, "id" | "type">[];
  ticketEvents: ReadonlyMap<string, readonly TicketEvent[]>;
  improvements: readonly ChangeRecord[];
}): FactoryTrend {
  const weeks = input.weeks.slice(-FACTORY_TREND_WEEKS);
  const starts = weeks.map((w) => Date.parse(w.start));
  const inWeek = (day: StoredRunDay, start: number) => {
    const t = Date.parse(day.day);
    return t >= start && t < start + WEEK_MS;
  };
  const failedPerWeek = starts.map((start) =>
    input.runDays
      .filter((d) => inWeek(d, start))
      .reduce((n, d) => n + Object.values(d.failedByCause ?? {}).reduce((a, b) => a + b, 0), 0),
  );
  const done = doneMoves(starts, input.tickets, input.ticketEvents);
  const raises = raisesPerWeek(starts, input.ticketEvents);
  /** A week's count per ticket moved to Done; null for a week with none done. */
  const perDone = (value: number, i: number) => {
    const n = done[i] ?? 0;
    return n === 0 ? null : round(value / n, 2);
  };
  // A week still under way holds only part of its counts; its direction would lean "better".
  const finished = starts.filter((s) => s + WEEK_MS <= input.to.getTime()).length;
  const series = (
    figure: FactoryFigure["figure"],
    better: FactoryFigure["better"],
    values: (number | null)[],
    target: number | null = null,
  ): FactoryFigure => ({
    figure,
    better,
    weeks: values,
    direction: factoryDirection(values.slice(0, finished), better),
    target: target === null ? null : factoryTarget(values, target, better),
  });

  const causes = new Map<string, number>();
  const first = starts[0] ?? input.to.getTime();
  for (const d of input.runDays) {
    if (Date.parse(d.day) < first) continue;
    for (const [cause, n] of Object.entries(d.failedByCause ?? {})) {
      causes.set(cause, (causes.get(cause) ?? 0) + n);
    }
  }

  return {
    from: new Date(first).toISOString(),
    to: input.to.toISOString(),
    weekStarts: weeks.map((w) => w.start),
    figures: [
      series(
        "ciGreenFirstTry",
        "higher",
        weeks.map((w) => w.ciGreenFirstTry.rate),
        FACTORY_CI_FIRST_TRY_TARGET,
      ),
      series(
        "reviewBlockers",
        "lower",
        weeks.map((w) => w.reviewBlockers),
      ),
      series(
        "reworks",
        "lower",
        weeks.map((w) => w.reworks),
      ),
      series("failedTasks", "lower", failedPerWeek),
      series(
        "costPerDone",
        "lower",
        weeks.map((w, i) => perDone(w.cost.estimatedCostUsd, i)),
      ),
      series(
        "needsYouPerTicket",
        "lower",
        raises.map((n, i) => perDone(n, i)),
      ),
    ],
    failedByCause: [...causes]
      .filter(([, count]) => count > 0)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([cause, count]) => ({ cause, count })),
    improvements: recentImprovements(input.improvements, input.to),
  };
}
