import type { ReactNode } from "react";
import type { DashboardFigure, DashboardWeek } from "@andy/contracts";
import { Badge } from "@/components/ui/badge";

/** Cards shared by the Dashboards page (DashboardsPage.tsx). */

/** A titled chart card; says when its figure is partial, or shows `empty` instead of a chart. */
export function ChartCard(props: {
  title: string;
  figures: DashboardFigure[];
  partial: Set<DashboardFigure>;
  empty: string | null;
  note?: ReactNode;
  children: ReactNode;
}) {
  const isPartial = props.figures.some((f) => props.partial.has(f));
  return (
    <section
      aria-label={props.title}
      className="min-w-0 space-y-2 rounded-lg border border-border bg-raised p-3"
    >
      <h3 className="flex items-center gap-2 text-sm font-semibold">
        {props.title}
        {isPartial && <Badge variant="attention">Partial: a read cap was reached</Badge>}
      </h3>
      {props.empty ? (
        // No axes for an empty figure: what is missing, in the chart's place.
        <div className="flex h-48 flex-col items-center justify-center gap-1 text-center">
          <p className="font-medium">Nothing to chart yet</p>
          <p className="max-w-xs text-sm text-muted-foreground">{props.empty}</p>
        </div>
      ) : (
        props.children
      )}
      {props.note && <p className="text-xs text-muted-foreground">{props.note}</p>}
    </section>
  );
}

/** Chat steps: the step's direct Claude turns, named `chat` or `<thing>-chat`. */
const isChatStep = (step: string) => step === "chat" || step.endsWith("-chat");

/**
 * AI-676: chat turns per step that ended on their output cap, so the reply was cut off. Thinking
 * counts toward the cap, so a long draft can stop short; this count sizes the caps.
 */
export function CappedChatTurns({
  weeks,
  partial,
}: {
  weeks: DashboardWeek[];
  partial: Set<DashboardFigure>;
}) {
  const totals = new Map<string, { turns: number; capped: number }>();
  for (const w of weeks) {
    for (const c of w.byStep) {
      if (!isChatStep(c.step) || c.runs === 0) continue;
      const t = totals.get(c.step) ?? { turns: 0, capped: 0 };
      t.turns += c.runs;
      t.capped += c.cappedTurns;
      totals.set(c.step, t);
    }
  }
  const rows = [...totals].sort((a, b) => b[1].capped - a[1].capped || a[0].localeCompare(b[0]));
  const capped = rows.reduce((n, [, t]) => n + t.capped, 0);
  return (
    <ChartCard
      title="Chat turns cut off at the output cap"
      figures={["cost"]}
      partial={partial}
      empty={rows.length ? null : "No chat turns in these weeks."}
      note={`${capped} chat turns ended on their output cap and were cut off. Counted since Dec 9, 2026.`}
    >
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="h-8 text-left">
              <th className="font-normal">Step</th>
              <th className="text-right font-normal">Chat turns</th>
              <th className="text-right font-normal">Cut off</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([step, t]) => (
              <tr key={step} className="h-8 border-t border-border">
                <td>{step}</td>
                <td className="text-right tabular-nums">{t.turns}</td>
                <td className="text-right tabular-nums">{t.capped}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </ChartCard>
  );
}
