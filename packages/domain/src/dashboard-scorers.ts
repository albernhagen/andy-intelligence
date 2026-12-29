import {
  RunStep,
  SCORER_FAILED_GRADES_MAX,
  ScorerId,
  type Run,
  type ScorerFailedGrade,
  type ScorerPassRates,
  type ScorerStepRates,
  type Ticket,
} from "@andy/contracts";

/**
 * Scorer pass rates on the dashboards (AI-1258): each scorer's pass rate per step and UTC week,
 * and the failed grades, computed on read from the grades stored on ended agent tasks (AI-1256).
 * Nothing is stored. Pure: the reader (`dashboard.ts`) reads the tasks under its cap.
 */

const WEEK_MS = 7 * 24 * 3_600_000;

/** An ended agent task with grades: only what the pass rates need, so a read keeps little. */
export interface GradedRun {
  id: string;
  projectId: string;
  ticketId: string | null;
  step: Run["step"];
  endedAt: string;
  grades: Run["scorerGrades"];
}

/**
 * When a capped read of ended tasks (newest first) was cut: the oldest end among `runs`, from
 * which every task was read (the store's cut is at or before it); `to` when none came back.
 * Null when the read was complete.
 */
export function gradedReadFrom(
  runs: readonly Pick<Run, "endedAt">[],
  complete: boolean,
  to: string,
): string | null {
  if (complete) return null;
  return runs.reduce<string>((min, r) => (r.endedAt && r.endedAt < min ? r.endedAt : min), to);
}

/** The ended tasks that have grades, slimmed to `GradedRun`. */
export function gradedRuns(runs: readonly Run[]): GradedRun[] {
  return runs.flatMap((r) =>
    r.endedAt && r.scorerGrades.length > 0
      ? [
          {
            id: r.id,
            projectId: r.projectId,
            ticketId: r.ticketId,
            step: r.step,
            endedAt: r.endedAt,
            grades: r.scorerGrades,
          },
        ]
      : [],
  );
}

/**
 * Pass rates per scorer and step for each of `weeks` weeks from `from` (Monday 00:00 UTC) to
 * `to`; a week with no grade has a null rate, never 0. Failed grades newest first, keyed to
 * their tickets through `tickets`. `readFrom`: when the task read was cut, the time from which
 * every task was read; a week starting at or before it is marked not `read`.
 */
export function scorerPassRates(
  window: { from: Date; to: Date; weeks: number },
  runs: readonly GradedRun[],
  tickets: readonly Pick<Ticket, "id" | "key">[],
  readFrom: string | null = null,
): ScorerPassRates {
  const cut = readFrom === null ? null : Date.parse(readFrom);
  const from = window.from.getTime();
  const to = window.to.getTime();
  const weekOf = (iso: string): number | null => {
    const t = Date.parse(iso);
    if (Number.isNaN(t) || t < from || t > to) return null;
    return Math.min(window.weeks - 1, Math.floor((t - from) / WEEK_MS));
  };
  const keyOf = new Map(tickets.map((t) => [t.id, t.key]));
  /** By scorer and step, then by week: grades given and passed. */
  const counts = new Map<string, Map<number, { graded: number; passed: number }>>();
  const failed: ScorerFailedGrade[] = [];
  for (const run of runs) {
    const week = weekOf(run.endedAt);
    if (week === null) continue;
    for (const grade of run.grades) {
      const id = `${grade.scorer}\u0000${run.step}`;
      const byWeek = counts.get(id) ?? new Map<number, { graded: number; passed: number }>();
      counts.set(id, byWeek);
      const c = byWeek.get(week) ?? { graded: 0, passed: 0 };
      byWeek.set(week, c);
      c.graded++;
      if (grade.passed) {
        c.passed++;
        continue;
      }
      failed.push({
        runId: run.id,
        projectId: run.projectId,
        ticketKey: run.ticketId ? (keyOf.get(run.ticketId) ?? null) : null,
        step: run.step,
        scorer: grade.scorer,
        label: grade.label,
        score: grade.score,
        passMark: grade.passMark,
        endedAt: run.endedAt,
      });
    }
  }
  const rates: ScorerStepRates[] = ScorerId.options.flatMap((scorer) =>
    RunStep.options.flatMap((step) => {
      const byWeek = counts.get(`${scorer}\u0000${step}`);
      if (!byWeek) return [];
      const weeks = Array.from({ length: window.weeks }, (_, i) => {
        const { graded, passed } = byWeek.get(i) ?? { graded: 0, passed: 0 };
        const read = cut === null || window.from.getTime() + i * WEEK_MS > cut;
        return { graded, passed, rate: graded === 0 ? null : round3(passed / graded), read };
      });
      return [{ scorer, step, weeks }];
    }),
  );
  failed.sort(
    (a, b) =>
      b.endedAt.localeCompare(a.endedAt) ||
      a.runId.localeCompare(b.runId) ||
      a.scorer.localeCompare(b.scorer),
  );
  return { rates, failed: failed.slice(0, SCORER_FAILED_GRADES_MAX), failedTotal: failed.length };
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
