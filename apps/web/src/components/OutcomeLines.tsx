import { Link } from "@tanstack/react-router";
import type { DashboardWeek, OutcomeGap, OutcomeNumber, WeekOutcomes } from "@andy/contracts";
import { durationText } from "@andy/domain";

/**
 * Weekly outcomes (AI-1067): one line per project with the eight numbers that say whether agent
 * work holds up, for the latest finished UTC week. Replaced the "By project" totals table.
 */

export interface OutcomeLine {
  projectId: string;
  key: string;
  weeks: DashboardWeek[];
}

const COLUMNS: { field: keyof WeekOutcomes; label: string; format: (n: number) => string }[] = [
  { field: "cleanMergeShare", label: "Merged with no hand commit", format: (n) => percent(n) },
  { field: "fixTasksPerPr", label: "Fix tasks per PR", format: (n) => n.toFixed(2) },
  { field: "postDeployFailures", label: "Post-deploy check failures", format: String },
  { field: "bugsFromMerged", label: "Bugs against merged tickets", format: String },
  { field: "reverts", label: "Reverts", format: String },
  { field: "readyToMergedHours", label: "Ready to merged (median)", format: (h) => hours(h) },
  { field: "costPerMerged", label: "Cost per merged ticket", format: (n) => `$${n.toFixed(2)}` },
  {
    field: "needsYouPerDone",
    label: "Needs-you flags per Done ticket",
    format: (n) => n.toFixed(2),
  },
];

/** Short text in the cell; the full reason sits under the table. */
const GAP: Record<OutcomeGap, { short: string; reason: string }> = {
  // AI-1198: no longer computed; only an answer cached before that change carries it.
  no_source: {
    short: "Not read yet",
    reason: "Not read yet: this number comes from an older saved answer; reload in a few minutes.",
  },
  nothing_merged: {
    short: "Nothing merged",
    reason: "Nothing merged: no PR or ticket merged that week to measure.",
  },
  no_start: {
    short: "No start",
    reason: "No start: the tickets done that week have no Ready move to measure from.",
  },
  not_read: {
    short: "Not read yet",
    reason: "Not read yet: some of the week's records were not rebuilt; reload in a minute.",
  },
};

const percent = (n: number) => `${Math.round(n * 100)}%`;
const hours = (h: number) => durationText(h * 60);
const weekLabel = (start: string) =>
  new Date(start).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** The latest finished week; the week under way only when it is the only one. */
export const outcomeWeek = (weeks: DashboardWeek[]) => weeks.at(-2) ?? weeks.at(-1);

export function OutcomeLines({ lines }: { lines: OutcomeLine[] }) {
  const week = outcomeWeek(lines[0]?.weeks ?? []);
  const gaps = new Set<OutcomeGap>();
  for (const line of lines) {
    // An answer cached before a column was added lacks its number (AI-1542).
    const outcomes: Partial<WeekOutcomes> | null | undefined = outcomeWeek(line.weeks)?.outcomes;
    for (const c of COLUMNS) {
      const number = outcomes?.[c.field];
      const gap = number ? number.gap : "not_read";
      if (gap) gaps.add(gap);
    }
  }
  return (
    <section
      aria-label="Weekly outcomes"
      className="min-w-0 space-y-2 rounded-lg border border-border bg-raised p-3"
    >
      <h3 className="heading-section">
        Weekly outcomes{week ? `, week of ${weekLabel(week.start)}` : ""}
      </h3>
      {/* A phone scrolls the table in its own box, not the page (design.md "Phone"). */}
      <div className="relative overflow-x-auto">
        <table className="w-full text-sm">
          <thead className="text-xs text-muted-foreground">
            <tr className="h-8 text-left">
              <th className="font-normal">Project</th>
              {COLUMNS.map((c) => (
                <th key={c.field} className="text-right font-normal">
                  {c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {lines.map((line) => {
              const outcomes = outcomeWeek(line.weeks)?.outcomes ?? null;
              return (
                <tr key={line.projectId} className="h-8 border-t border-border tabular-nums">
                  <td>
                    <Link
                      to="/p/$projectId/insights/metrics"
                      params={{ projectId: line.projectId }}
                      className="underline-offset-2 hover:underline"
                    >
                      {line.key}
                    </Link>
                  </td>
                  {COLUMNS.map((c) => (
                    <td key={c.field} className="text-right">
                      <Cell number={outcomes?.[c.field] ?? null} format={c.format} />
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {gaps.size > 0 && (
        <ul className="space-y-1 text-xs text-muted-foreground">
          {[...gaps].map((g) => (
            <li key={g}>{GAP[g].reason}</li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A value, or "Unavailable" with its short reason (null: an answer cached before AI-1067). */
function Cell({ number, format }: { number: OutcomeNumber | null; format: (n: number) => string }) {
  if (number && number.value !== null) return <>{format(number.value)}</>;
  const gap = GAP[number?.gap ?? "not_read"];
  return (
    <span className="text-muted-foreground" title={gap.reason}>
      Unavailable: {gap.short.toLowerCase()}
    </span>
  );
}
