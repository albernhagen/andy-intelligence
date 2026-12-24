import type {
  ChangeRecord,
  DashboardFigure,
  FactoryDirection,
  FactoryFigure,
  FactoryFigureName,
  FactoryTrend,
} from "@andy/contracts";
import { ChartCard } from "@/components/DashboardCards";
import { changeRecordText } from "@/components/ChangeRecords";
import { TicketKey } from "@/components/TicketKey";
import { Badge } from "@/components/ui/badge";

/**
 * Is the factory getting better (AI-942)? Insights → Metrics' factory block: each figure's last
 * 12 weeks and its direction, failed agent tasks by cause, and the improvements merged in the
 * last 60 days with their verdicts (AI-941), each linked to its ticket or PR.
 */

const FIGURE_LABEL: Record<FactoryFigureName, string> = {
  ciGreenFirstTry: "CI green on first try",
  reviewBlockers: "Review blockers",
  reworks: "Rework",
  failedTasks: "Failed agent tasks",
  costPerDone: "Cost per Done ticket",
  needsYouPerTicket: "Needs-you items per Done ticket",
};

const DIRECTION: Record<
  FactoryDirection,
  { label: string; variant: "success" | "default" | "danger" }
> = {
  better: { label: "Better", variant: "success" },
  flat: { label: "Flat", variant: "default" },
  worse: { label: "Worse", variant: "danger" },
};

/** A week's value in the figure's unit. */
export function factoryValueText(figure: FactoryFigureName, value: number | null): string {
  if (value === null) return "–";
  if (figure === "ciGreenFirstTry") return `${Math.round(value * 100)}%`;
  if (figure === "costPerDone") return `$${value.toFixed(2)}`;
  return String(value);
}

/** The latest week with a value, so a quiet current week doesn't read as zero. */
const latest = (weeks: readonly (number | null)[]) =>
  [...weeks].reverse().find((v): v is number => v !== null) ?? null;

/** Bars for the weekly values, tallest at the series' highest; a missing week draws none. */
function Sparkline({ figure }: { figure: FactoryFigure }) {
  const max = Math.max(0, ...figure.weeks.map((v) => v ?? 0));
  const w = 6;
  const gap = 2;
  const h = 20;
  return (
    <svg
      role="img"
      aria-label={`${FIGURE_LABEL[figure.figure]} per week: ${figure.weeks
        .map((v) => factoryValueText(figure.figure, v))
        .join(", ")}`}
      width={figure.weeks.length * (w + gap)}
      height={h}
      className="text-running"
    >
      {figure.weeks.map((v, i) =>
        v === null ? null : (
          <rect
            key={i}
            x={i * (w + gap)}
            y={h - (max === 0 ? 1 : Math.max(1, (v / max) * h))}
            width={w}
            height={max === 0 ? 1 : Math.max(1, (v / max) * h)}
            rx={1}
            fill="currentColor"
          />
        ),
      )}
    </svg>
  );
}

/** AI-1185: the figure's target and whether its latest value meets it; empty without one. */
function TargetCell({ figure }: { figure: FactoryFigure }) {
  // An answer cached before AI-1185 has no `target`.
  const target = figure.target ?? null;
  if (!target) return null;
  return (
    <span className="inline-flex items-center gap-2">
      <span className="tabular-nums">{factoryValueText(figure.figure, target.value)}</span>
      {target.met !== null && (
        <Badge variant={target.met ? "success" : "danger"}>
          {target.met ? "Met" : "Below target"}
        </Badge>
      )}
    </span>
  );
}

function SourceLink({ record }: { record: ChangeRecord }) {
  const pr = `https://github.com/${record.pullRequest.repo}/pull/${record.pullRequest.number}`;
  return (
    <span className="flex flex-wrap items-center gap-x-2">
      {record.ticketKey && (
        <TicketKey projectId={record.sourceProjectId} ticketKey={record.ticketKey} />
      )}
      <a
        href={pr}
        target="_blank"
        rel="noreferrer"
        className="tabular-nums underline-offset-2 hover:underline"
      >
        PR #{record.pullRequest.number}
      </a>
    </span>
  );
}

const VERDICT_VARIANT = {
  helped: "success",
  worse: "danger",
  no_effect: "default",
  not_enough_data: "default",
} as const;

const VERDICT_LABEL = {
  helped: "Helped",
  worse: "Worse",
  no_effect: "No effect",
  not_enough_data: "Not enough data",
} as const;

export function FactoryTrendPanel({
  factory,
  partial,
}: {
  factory: FactoryTrend;
  partial: Set<DashboardFigure>;
}) {
  return (
    <ChartCard
      title="Is the factory getting better?"
      figures={["ciGreenFirstTry", "reviewBlockers", "reworks", "cost"]}
      partial={partial}
      empty={null}
      note="The last 12 weeks, oldest first. Only CI green on first try has a target: met when its latest value reaches it. Direction compares the later half of the finished weeks with the earlier half (the week under way is left out); a move under 10% is flat."
    >
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="h-8 text-left">
              <th className="font-normal">Figure</th>
              <th className="font-normal">12 weeks</th>
              <th className="text-right font-normal">Latest</th>
              <th className="text-right font-normal">Target</th>
              <th className="text-right font-normal">Direction</th>
            </tr>
          </thead>
          <tbody>
            {factory.figures.map((f) => (
              <tr key={f.figure} className="h-9 border-t border-border">
                <td>{FIGURE_LABEL[f.figure]}</td>
                <td>
                  <Sparkline figure={f} />
                </td>
                <td className="text-right tabular-nums">
                  {factoryValueText(f.figure, latest(f.weeks))}
                </td>
                <td className="text-right">
                  <TargetCell figure={f} />
                </td>
                <td className="text-right">
                  {f.direction ? (
                    <Badge variant={DIRECTION[f.direction].variant}>
                      {DIRECTION[f.direction].label}
                    </Badge>
                  ) : (
                    <span className="text-xs text-muted-foreground">Not enough data</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {factory.failedByCause.length > 0 && (
        <p className="text-sm text-muted-foreground">
          Failed agent tasks by cause:{" "}
          {factory.failedByCause
            .map((c) => `${c.cause.replaceAll("_", " ")} ${c.count}`)
            .join(", ")}
        </p>
      )}
      <h4 className="pt-2 text-sm font-semibold">Improvements in the last 60 days</h4>
      {factory.improvements.length === 0 ? (
        <p className="text-sm text-muted-foreground">No improvements merged in the last 60 days.</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {factory.improvements.map((r) => (
            <li key={`${r.sourceProjectId}/${r.id}`} className="flex flex-wrap items-center gap-2">
              <Badge variant={r.verdict ? VERDICT_VARIANT[r.verdict] : "running"}>
                {r.verdict ? VERDICT_LABEL[r.verdict] : "Measuring"}
              </Badge>
              <SourceLink record={r} />
              <span className="text-muted-foreground">{changeRecordText(r)}</span>
            </li>
          ))}
        </ul>
      )}
    </ChartCard>
  );
}
