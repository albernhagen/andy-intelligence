import { Link } from "@tanstack/react-router";
import type {
  DashboardFigure,
  DashboardWeek,
  ScorerId,
  ScorerPassRates as Rates,
} from "@andy/contracts";
import { ChartCard } from "@/components/DashboardCards";
import { TicketKey } from "@/components/TicketKey";

/**
 * Scorer pass rates (AI-1258) on Insights → Metrics: each scorer's pass rate per step and UTC
 * week, from the grades on a sample of agent tasks, then the failed grades, each linked to the
 * agent task it graded. A week with no grades shows no value, never 0%.
 */

const SCORER_LABEL: Record<ScorerId, string> = {
  code_quality: "Code quality",
  efficiency: "Efficiency",
  procedure_compliance: "Procedure compliance",
};

const weekLabel = (start: string) =>
  new Date(start).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const percent = (n: number) => `${Math.round(n * 100)}%`;
const NOT_READ = "Not all of this week's agent tasks were read: the read reached its cap";
const weekTitle = (w: Rates["rates"][number]["weeks"][number]) => {
  if (w.rate === null) return w.read ? undefined : NOT_READ;
  const counts = `${w.passed} of ${w.graded} passed`;
  return w.read ? counts : `${counts}. ${NOT_READ}`;
};

export function ScorerPassRates({
  scorers,
  weeks,
  partial,
}: {
  scorers: Rates;
  weeks: DashboardWeek[];
  partial: Set<DashboardFigure>;
}) {
  const graded = scorers.rates.reduce((n, r) => n + r.weeks.reduce((m, w) => m + w.graded, 0), 0);
  return (
    <ChartCard
      title="Scorer pass rates"
      figures={["scorers"]}
      partial={partial}
      empty={scorers.rates.length ? null : "No agent task was graded in these weeks."}
      note={`${graded} grades on a sample of agent tasks, by the week the task ended. A blank week had no grades; "not read" marks a week the capped task read didn't reach.`}
    >
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="h-8 text-left">
              <th className="font-normal">Scorer</th>
              <th className="font-normal">Step</th>
              {weeks.map((w) => (
                <th key={w.start} className="text-right font-normal tabular-nums">
                  {weekLabel(w.start)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {scorers.rates.map((r) => (
              <tr key={`${r.scorer}-${r.step}`} className="h-8 border-t border-border">
                <td>{SCORER_LABEL[r.scorer]}</td>
                <td>{r.step}</td>
                {r.weeks.map((w, i) => (
                  <td
                    key={weeks[i]?.start ?? i}
                    className="text-right tabular-nums"
                    title={weekTitle(w)}
                  >
                    {w.rate !== null ? (
                      percent(w.rate)
                    ) : w.read ? (
                      <span className="sr-only">No grades</span>
                    ) : (
                      <span className="text-muted-foreground">not read</span>
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {scorers.failed.length > 0 && <FailedGrades scorers={scorers} />}
    </ChartCard>
  );
}

function FailedGrades({ scorers }: { scorers: Rates }) {
  const { failed, failedTotal } = scorers;
  return (
    <section aria-label="Failed grades" className="space-y-1 pt-2">
      <h4 className="text-xs text-muted-foreground">
        Failed grades
        {failedTotal > failed.length ? `: the newest ${failed.length} of ${failedTotal}` : ""}
      </h4>
      <ul className="space-y-1 text-sm">
        {failed.map((f) => (
          <li key={`${f.runId}-${f.scorer}`} className="flex flex-wrap items-center gap-x-2">
            <Link
              to="/p/$projectId/runs/$runId"
              params={{ projectId: f.projectId, runId: f.runId }}
              className="underline-offset-2 hover:underline"
            >
              Agent task · {f.step}
            </Link>
            {f.ticketKey && <TicketKey projectId={f.projectId} ticketKey={f.ticketKey} />}
            <span>
              {SCORER_LABEL[f.scorer]}: {f.label}, {percent(f.score)} against {percent(f.passMark)}
            </span>
            <span className="text-xs text-muted-foreground tabular-nums">
              {weekLabel(f.endedAt)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
