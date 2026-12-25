import {
  TOLERANCE_REVIEW_MIN_WEEKS,
  TOLERANCE_REVIEW_WEEKS,
  WorkTrackerError,
  type EventActor,
  type GuardedOutcome,
  type Project,
  type ProjectDashboard,
  type ToleranceDropRecord,
  type ToleranceLimitRecommendation,
  type ToleranceLimitReview,
  type ToleranceLimitsReview as Review,
  type WeekOutcomes,
  type WorkTracker,
} from "@andy/contracts";
import type { DashboardReader } from "./dashboard";
import { dashboardWindow } from "./dashboard";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";
import {
  GUARDED_OUTCOMES,
  OUTCOME_LINES,
  crosses,
  outcomeLinesOf,
  type OutcomeLineValues,
} from "./tolerance-guard";

/**
 * The tolerance limits review (AI-1250): how each weekly outcome guard limit (AI-1069) did over
 * the last 12 finished UTC weeks, read from the weekly outcome numbers Insights already shows
 * (AI-1067) and the drops the guard logged. With enough data it recommends keeping a limit or
 * loosening it; a limit changes only when Andy accepts.
 *
 * The rule: when Andy restored more than half the drops a limit caused, the limit was too tight,
 * and the proposal is the worst value among the restored weeks, so those weeks would have stayed
 * within it. Otherwise the drops held (or there were none) and it recommends keeping the limit.
 */

/** One project's input: its limits, its drop log and its finished weeks' outcome numbers. */
export interface ReviewProject {
  key: string;
  lines: OutcomeLineValues;
  drops: readonly ToleranceDropRecord[];
  /** Finished weeks, any order; `outcomes` null for a week with nothing read. */
  weeks: readonly { start: string; outcomes: WeekOutcomes | null }[];
}

const fmt = (outcome: GuardedOutcome, n: number) =>
  OUTCOME_LINES[outcome].share ? `${Math.round(n * 100)}%` : String(n);

/**
 * A proposal rounded outward, so the restored weeks stay within it: shares down to a whole
 * percent, fix tasks up to a tenth, counts up to a whole number.
 */
function rounded(outcome: GuardedOutcome, v: number): number {
  // The 1e-9 absorbs float error (0.57 * 100 is 56.99999999999999), so an exact value stays put.
  if (OUTCOME_LINES[outcome].share) return Math.floor(v * 100 + 1e-9) / 100;
  if (outcome === "fixTasksPerPr") return Math.ceil(v * 10 - 1e-9) / 10;
  return Math.ceil(v - 1e-9);
}

/** The value of one project-week, null when unread: a partial or capped read has no value. */
const valueOf = (outcomes: WeekOutcomes | null, outcome: GuardedOutcome): number | null => {
  const n = outcomes?.[outcome];
  return n && n.value !== null && n.gap === null ? n.value : null;
};

/** One project's numbers for one limit over the weeks. */
function projectTally(outcome: GuardedOutcome, p: ReviewProject, weekStarts: ReadonlySet<string>) {
  const values = new Map<string, number>();
  let crossed = 0;
  for (const w of p.weeks) {
    const v = weekStarts.has(w.start) ? valueOf(w.outcomes, outcome) : null;
    if (v === null) continue;
    values.set(w.start, v);
    if (crosses(outcome, v, p.lines[outcome])) crossed += 1;
  }
  const drops = p.drops.filter((d) => weekStarts.has(d.week) && d.outcomes.includes(outcome));
  const restored = drops.filter((d) => d.restored);
  const restoredValues = restored.flatMap((d) => {
    const v = values.get(d.week);
    return v === undefined ? [] : [v];
  });
  return {
    weeks: values.size,
    crossed,
    drops: drops.length,
    restores: restored.length,
    restoredValues,
  };
}

/** One limit's review. Pure. */
export function reviewLimit(
  outcome: GuardedOutcome,
  projects: readonly ReviewProject[],
  weekStarts: ReadonlySet<string>,
): ToleranceLimitReview {
  const { label, worse, share } = OUTCOME_LINES[outcome];
  let weeksWithValue = 0;
  let crossings = 0;
  let drops = 0;
  let restores = 0;
  const crossedIn: { key: string; weeks: number }[] = [];
  const restoredValues: number[] = [];
  for (const p of projects) {
    const t = projectTally(outcome, p, weekStarts);
    weeksWithValue += t.weeks;
    crossings += t.crossed;
    drops += t.drops;
    restores += t.restores;
    restoredValues.push(...t.restoredValues);
    if (t.crossed > 0) crossedIn.push({ key: p.key, weeks: t.crossed });
  }
  const lines = [...new Set(projects.map((p) => p.lines[outcome]))];
  const current =
    lines.length === 0
      ? OUTCOME_LINES[outcome].line
      : lines.length === 1
        ? (lines[0] ?? null)
        : null;
  const recommendation =
    weeksWithValue < TOLERANCE_REVIEW_MIN_WEEKS
      ? null
      : recommend(outcome, current, tightest(outcome, lines), {
          crossings,
          drops,
          restores,
          restoredValues,
        });
  return {
    outcome,
    label,
    worse,
    share: !!share,
    current,
    weeksWithValue,
    crossings,
    crossedIn,
    drops,
    restores,
    recommendation,
  };
}

/** The tightest of the projects' limits: the one a proposal must be looser than to loosen any. */
function tightest(outcome: GuardedOutcome, lines: readonly number[]): number {
  if (lines.length === 0) return OUTCOME_LINES[outcome].line;
  return OUTCOME_LINES[outcome].worse === "below" ? Math.max(...lines) : Math.min(...lines);
}

function recommend(
  outcome: GuardedOutcome,
  current: number | null,
  tightestLine: number,
  n: { crossings: number; drops: number; restores: number; restoredValues: number[] },
): ToleranceLimitRecommendation {
  const keepAt = current ?? OUTCOME_LINES[outcome].line;
  const keep = (why: string): ToleranceLimitRecommendation => ({
    action: "keep",
    limit: keepAt,
    why,
  });
  if (n.drops === 0) {
    return keep(
      n.crossings === 0
        ? "No week crossed it."
        : `It was crossed ${n.crossings} times but caused no drop (another limit dropped the Tolerance that week, or it was at its lowest).`,
    );
  }
  if (n.restores * 2 <= n.drops || n.restoredValues.length === 0) {
    return keep(`Andy kept ${n.drops - n.restores} of the ${n.drops} drops it caused.`);
  }
  const worst =
    OUTCOME_LINES[outcome].worse === "below"
      ? Math.min(...n.restoredValues)
      : Math.max(...n.restoredValues);
  const limit = rounded(outcome, worst);
  // A proposal not past the limit in force isn't looser: accepted already, or loose enough.
  // With limits that differ by project, it must be looser than the tightest to loosen any;
  // accept then writes it only where it is looser, never tightening a project.
  if (!crosses(outcome, limit, tightestLine)) {
    return keep(
      current === null
        ? `Every project's limit already covers the restored weeks.`
        : `Its limit of ${fmt(outcome, current)} already covers the restored weeks.`,
    );
  }
  return {
    action: "change",
    limit,
    why: `Andy restored ${n.restores} of the ${n.drops} drops it caused; a limit of ${fmt(outcome, limit)} would have kept those weeks within it.`,
  };
}

/** The whole review from its inputs. Pure. */
export function toleranceLimitsReview(
  projects: readonly ReviewProject[],
  window: { from: Date; to: Date; weekStarts: readonly string[] },
  partial: boolean,
): Review {
  const starts = new Set(window.weekStarts);
  return {
    from: window.from.toISOString(),
    to: window.to.toISOString(),
    minWeeks: TOLERANCE_REVIEW_MIN_WEEKS,
    projects: projects.map((p) => p.key),
    partial,
    limits: GUARDED_OUTCOMES.map((o) => reviewLimit(o, projects, starts)),
  };
}

const WEEK_MS = 7 * 24 * 3_600_000;

export interface ToleranceReviewDeps {
  tracker: Pick<WorkTracker, "listProjects" | "updateProject">;
  dashboard: Pick<DashboardReader, "all">;
  now: () => Date;
}

/**
 * Reads the review over the projects the caller may read (the dashboard's cap applies), and
 * applies an accepted recommendation to every covered project.
 */
export class ToleranceReview {
  constructor(private readonly deps: ToleranceReviewDeps) {}

  async read(canRead: (projectId: string) => Promise<boolean>, caller: string) {
    const { tracker, dashboard, now } = this.deps;
    // 12 finished weeks plus the one under way, which is left out.
    const window = dashboardWindow(now(), TOLERANCE_REVIEW_WEEKS + 1);
    const [board, listed] = await Promise.all([
      dashboard.all(window, canRead, caller),
      tracker.listProjects(),
    ]);
    const byId = new Map(listed.map((p) => [p.id, p]));
    const covered = board.projects.flatMap((d) => {
      const p = byId.get(d.projectId);
      return p ? [{ project: p, dashboard: d }] : [];
    });
    const from = window.from;
    const to = new Date(from.getTime() + TOLERANCE_REVIEW_WEEKS * WEEK_MS);
    const weekStarts = Array.from({ length: TOLERANCE_REVIEW_WEEKS }, (_, i) =>
      new Date(from.getTime() + i * WEEK_MS).toISOString(),
    );
    const review = toleranceLimitsReview(
      covered.map((c) => reviewProject(c.project, c.dashboard)),
      { from, to, weekStarts },
      board.partial.includes("projects"),
    );
    return { review, projects: covered.map((c) => c.project) };
  }

  /**
   * Andy accepts one limit's recommendation: only that limit changes, on every covered project
   * whose limit is tighter than it (a looser one is left alone, never tightened), and only when
   * the caller holds `change_project_settings` on each (checked before any write). Refused,
   * changing nothing, when a fresh review no longer recommends that limit, or when the review
   * is partial (the dashboard's project cap left projects out, which would keep their old limit).
   */
  async accept(
    outcome: GuardedOutcome,
    limit: number,
    actor: EventActor,
    canRead: (projectId: string) => Promise<boolean>,
  ): Promise<{ outcome: GuardedOutcome; limit: number; projects: string[] }> {
    const { review, projects } = await this.read(canRead, actor);
    const rec = review.limits.find((l) => l.outcome === outcome)?.recommendation;
    if (!rec || rec.action !== "change" || rec.limit !== limit) {
      throw new DomainError(
        "invalid_transition",
        `The review no longer recommends changing ${OUTCOME_LINES[outcome].label} to ${fmt(outcome, limit)}; open it again`,
      );
    }
    if (review.partial) {
      throw new DomainError(
        "invalid_transition",
        "The review left projects out (the read was capped), so accepting would change only some; nothing changed",
      );
    }
    for (const p of projects) requireCan(actor, "change_project_settings", p.id);
    const loosened = projects.filter((p) => crosses(outcome, limit, outcomeLinesOf(p)[outcome]));
    for (const p of loosened) {
      const before = JSON.stringify(p.outcomeLimits);
      try {
        await this.deps.tracker.updateProject(
          p.id,
          { outcomeLimits: { ...p.outcomeLimits, [outcome]: limit } },
          (current) => JSON.stringify(current.outcomeLimits) === before,
        );
      } catch (err) {
        if (err instanceof WorkTrackerError && err.code === "conflict") {
          throw new DomainError(
            "invalid_transition",
            `${p.key}'s limits changed since the review was read; open it again`,
          );
        }
        throw err;
      }
    }
    const keys = loosened.map((p) => p.key);
    log({ outcome, limit, projects: keys });
    return { outcome, limit, projects: keys };
  }
}

function reviewProject(project: Project, dashboard: ProjectDashboard): ReviewProject {
  return {
    key: project.key,
    lines: outcomeLinesOf(project),
    drops: project.toleranceDropLog,
    weeks: dashboard.weeks.map((w) => ({ start: w.start, outcomes: w.outcomes })),
  };
}

function log(fields: Record<string, unknown>): void {
  console.log(
    JSON.stringify({
      severity: "INFO",
      message: "tolerance limit changed",
      component: "tolerance-review",
      ...fields,
    }),
  );
}
