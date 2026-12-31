import type { ReactNode } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import type {
  SeverityCounts,
  SystemReviewTrend,
  SystemReviewTrendWeek,
  SystemReviewVerdict,
} from "@andy/contracts";
import {
  chartColor,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { cn } from "@/lib/utils";

/**
 * Review trends (AI-592) on the Reviews page: per review type, the last 12 weeks of open findings
 * by severity, findings opened vs closed, the verdict of each week's newest run and the mean age of
 * what is open now; on the all-projects grid, a sparkline of open findings. The data comes from
 * the API (`trend` on each type's state, domain `reviewTrend`).
 */

const SEVERITY_CONFIG = {
  critical: { label: "Critical", color: "var(--destructive)" },
  high: { label: "High", color: "var(--attention)" },
  medium: { label: "Medium", color: "var(--running)" },
  low: { label: "Low", color: "var(--muted-foreground)" },
} satisfies ChartConfig;

const FLOW_CONFIG = {
  opened: { label: "New", color: "var(--attention)" },
  closed: { label: "Closed", color: "var(--success)" },
} satisfies ChartConfig;

const VERDICT_CELL: Record<SystemReviewVerdict, { label: string; className: string }> = {
  pass: { label: "Pass", className: "bg-success" },
  concerns: { label: "Concerns", className: "bg-attention" },
  fail: { label: "Fail", className: "bg-destructive" },
  not_applicable: { label: "Not applicable", className: "bg-muted-foreground/40" },
  skipped: { label: "Skipped, no changes", className: "bg-muted" },
};

const INITIAL_SIZE = { width: 320, height: 144 };

/** "Nov 30": a week's Monday, short. */
const weekLabel = (week: string) =>
  new Date(`${week}T00:00:00.000Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });

export const openTotal = (c: SeverityCounts) => c.critical + c.high + c.medium + c.low;

/** A type's trend section on its card: two charts, the verdict strip and the open age. */
export function ReviewTrendPanel({
  title,
  trend,
}: {
  title: string;
  trend: SystemReviewTrend | null;
}) {
  if (!trend)
    return <p className="text-xs text-muted-foreground">Trends start after the second run.</p>;
  const rows = trend.weeks.map((w) => ({
    week: weekLabel(w.week),
    ...(w.open ?? { critical: 0, high: 0, medium: 0, low: 0 }),
    opened: w.opened,
    closed: w.closed,
  }));
  return (
    <div className="space-y-2" aria-label={`${title} trends, last 12 weeks`} role="group">
      <div className="grid gap-3 sm:grid-cols-2">
        <TrendChart title="Open findings by severity" config={SEVERITY_CONFIG} rows={rows}>
          {(["low", "medium", "high", "critical"] as const).map((s) => (
            <Bar
              key={s}
              dataKey={s}
              stackId="open"
              fill={chartColor(s)}
              isAnimationActive={false}
            />
          ))}
        </TrendChart>
        <TrendChart title="New vs closed per week" config={FLOW_CONFIG} rows={rows}>
          <Bar dataKey="opened" fill={chartColor("opened")} isAnimationActive={false} />
          <Bar dataKey="closed" fill={chartColor("closed")} isAnimationActive={false} />
        </TrendChart>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <VerdictStrip weeks={trend.weeks} />
        <span>
          {trend.meanOpenAgeDays === null
            ? "Nothing open"
            : `Open findings: ${trend.meanOpenAgeDays} days old on average`}
        </span>
      </div>
    </div>
  );
}

function TrendChart(props: {
  title: string;
  config: ChartConfig;
  rows: Record<string, unknown>[];
  children: ReactNode;
}) {
  return (
    <figure className="space-y-1">
      <figcaption className="text-xs font-medium">{props.title}</figcaption>
      <ChartContainer config={props.config} className="h-36 w-full" initialDimension={INITIAL_SIZE}>
        <BarChart data={props.rows} accessibilityLayer>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="week" tickLine={false} axisLine={false} minTickGap={8} />
          <YAxis tickLine={false} axisLine={false} width={28} allowDecimals={false} />
          <ChartTooltip content={<ChartTooltipContent />} />
          <ChartLegend
            content={<ChartLegendContent className="flex-wrap gap-y-1" />}
            itemSorter={null}
          />
          {props.children}
        </BarChart>
      </ChartContainer>
    </figure>
  );
}

/** One square per week, coloured by the week's newest verdict; empty when none ran. */
function VerdictStrip({ weeks }: { weeks: SystemReviewTrendWeek[] }) {
  return (
    <span className="flex items-center gap-2">
      <span>Verdicts</span>
      <ol className="flex gap-0.5" aria-label="Verdict per week">
        {weeks.map((w) => {
          const v = w.verdict ? VERDICT_CELL[w.verdict] : null;
          const text = `Week of ${weekLabel(w.week)}: ${v ? v.label : "no review"}`;
          return (
            <li
              key={w.week}
              title={text}
              aria-label={text}
              data-verdict={w.verdict ?? "none"}
              className={cn("size-3 rounded-sm border", v ? v.className : "bg-transparent")}
            />
          );
        })}
      </ol>
    </span>
  );
}

/** Open findings per week as a tiny line, for the all-projects grid; weeks before any run left out. */
export function OpenSparkline({ trend }: { trend: SystemReviewTrend }) {
  const points = trend.weeks
    .map((w, i) => ({ i, v: w.open ? openTotal(w.open) : null }))
    .filter((p): p is { i: number; v: number } => p.v !== null);
  if (points.length === 0) return null;
  const width = 60;
  const height = 16;
  const max = Math.max(1, ...points.map((p) => p.v));
  const step = width / Math.max(1, trend.weeks.length - 1);
  const xy = points.map((p) => ({
    x: Number((p.i * step).toFixed(1)),
    y: Number((height - 1 - (p.v / max) * (height - 2)).toFixed(1)),
  }));
  const label = `Open findings, last 12 weeks: ${points.map((p) => p.v).join(", ")}`;
  return (
    <svg
      role="img"
      aria-label={label}
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className="shrink-0 text-muted-foreground"
      data-sparkline
    >
      <title>{label}</title>
      {xy.length === 1 ? (
        xy.map((p) => <circle key="dot" cx={p.x} cy={p.y} r={1.5} fill="currentColor" />)
      ) : (
        <polyline
          points={xy.map((p) => `${p.x},${p.y}`).join(" ")}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
        />
      )}
    </svg>
  );
}
