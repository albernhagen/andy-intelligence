import type {
  Dashboard,
  DashboardFigure,
  DashboardUsageDay,
  ProjectDashboard,
} from "@andy/contracts";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { ChartCard } from "@/components/DashboardCards";
import {
  chartColor,
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";

/**
 * GitHub calls and agent task minutes per project per day on Insights (AI-1060): who uses the
 * GitHub App's hourly limit and the Claude subscription, over the last 14 UTC days whatever the
 * weeks picked. One project: its own bars. All projects: bars stacked by project (calls also
 * by the platform, for work done for no project), and the 14-day totals per project.
 */

/** Series colours come from the tokens, in this order (design.md: never a raw colour). */
const PALETTE = [
  "var(--running)",
  "var(--success)",
  "var(--attention)",
  "var(--primary)",
  "var(--destructive)",
  "var(--border)",
];
/** No project id starts with "_", so the Platform series never shares a project's key. */
const PLATFORM = "_platform";

const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const dayLabel = (day: string) =>
  new Date(day).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
/** Before the first measure; the container resizes to its width once laid out. */
const INITIAL_SIZE = { width: 640, height: 192 };

interface Series {
  key: string;
  label: string;
  usage: DashboardUsageDay[];
}

/** The series each chart stacks: one project's own, or each project's and the platform's. */
export function usageSeries(data: ProjectDashboard | Dashboard): Series[] {
  if (!("projects" in data)) return [{ key: data.projectId, label: data.key, usage: data.usage }];
  return [
    ...data.projects.map((p) => ({ key: p.projectId, label: p.key, usage: p.usage })),
    { key: PLATFORM, label: "Platform", usage: data.platformUsage },
  ];
}

const total = (usage: DashboardUsageDay[], f: (u: DashboardUsageDay) => number) =>
  usage.reduce((n, u) => n + f(u), 0);

export function UsagePanel({ data }: { data: ProjectDashboard | Dashboard }) {
  const partial = new Set<DashboardFigure>(data.partial);
  const series = usageSeries(data);
  const days = data.usage.map((u) => u.day);
  if (days.length === 0) return null;
  const chart = (title: string, field: "codeHostCalls" | "agentMinutes", unit: string) => {
    const shown = series.filter((s) => total(s.usage, (u) => u[field]) > 0);
    const config: ChartConfig = Object.fromEntries(
      shown.map((s, i) => [s.key, { label: s.label, color: PALETTE[i % PALETTE.length] }]),
    );
    const rows = days.map((day) => ({
      day: dayLabel(day),
      ...Object.fromEntries(
        shown.map((s) => [s.key, s.usage.find((u) => u.day === day)?.[field] ?? 0]),
      ),
    }));
    return (
      <ChartCard
        title={title}
        figures={["usage"]}
        partial={partial}
        empty={shown.length ? null : `No ${unit} recorded in the last 14 days.`}
      >
        <ChartContainer config={config} className="h-48 w-full" initialDimension={INITIAL_SIZE}>
          <BarChart data={rows} accessibilityLayer>
            <CartesianGrid vertical={false} />
            <XAxis dataKey="day" tickLine={false} axisLine={false} />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={40}
              tickFormatter={(v: number) => compact.format(v)}
            />
            <ChartTooltip content={<ChartTooltipContent />} />
            <ChartLegend
              content={<ChartLegendContent className="flex-wrap gap-y-1" />}
              itemSorter={null}
            />
            {shown.map((s) => (
              <Bar key={s.key} dataKey={s.key} stackId="usage" fill={chartColor(s.key)} />
            ))}
          </BarChart>
        </ChartContainer>
      </ChartCard>
    );
  };
  return (
    <section aria-label="GitHub calls and agent task minutes" className="space-y-2">
      <h3 className="heading-section">GitHub calls and agent task minutes, last 14 days</h3>
      <p className="text-sm text-muted-foreground">
        Who uses the GitHub App&apos;s hourly call limit and the Claude subscription, per UTC day.
        Minutes run from an agent task&apos;s start to its end, on the day it ended.
      </p>
      <div className="grid gap-4 lg:grid-cols-2">
        {chart("GitHub calls per day", "codeHostCalls", "GitHub calls")}
        {chart("Agent task minutes per day", "agentMinutes", "agent task minutes")}
      </div>
      {series.length > 1 && <UsageTotals series={series} />}
    </section>
  );
}

function UsageTotals({ series }: { series: Series[] }) {
  return (
    <div className="relative overflow-x-auto rounded-lg border border-border bg-raised p-3">
      <table className="w-full text-sm" aria-label="Usage by project, last 14 days">
        <thead className="text-xs text-muted-foreground">
          <tr className="h-8 text-left">
            <th className="font-normal">Project</th>
            <th className="text-right font-normal">GitHub calls</th>
            <th className="text-right font-normal">Agent task minutes</th>
          </tr>
        </thead>
        <tbody>
          {series.map((s) => (
            <tr key={s.key} className="h-8 border-t border-border tabular-nums">
              <td>{s.label}</td>
              <td className="text-right">
                {compact.format(total(s.usage, (u) => u.codeHostCalls))}
              </td>
              <td className="text-right">
                {s.key === PLATFORM ? "—" : compact.format(total(s.usage, (u) => u.agentMinutes))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
