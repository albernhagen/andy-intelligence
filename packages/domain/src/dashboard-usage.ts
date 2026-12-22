import {
  DASHBOARD_USAGE_DAYS,
  type CodeHostCallDay,
  type DashboardUsageDay,
  type StoredRunDay,
} from "@andy/contracts";
import { DAY_MS, dayStartOf, round } from "./dashboard-days";

/**
 * Use of the shared limits per project and UTC day on Insights (AI-1060): code host calls from
 * the call meter's daily records, agent task minutes from the stored agent-task day records
 * (AI-624). Pure; `DashboardReader` reads the records.
 */

/** The last `DASHBOARD_USAGE_DAYS` UTC days (00:00 each), oldest first, the last holding `now`. */
export function usageDays(now: Date): string[] {
  const today = Date.parse(dayStartOf(now.toISOString()));
  return Array.from({ length: DASHBOARD_USAGE_DAYS }, (_, i) =>
    new Date(today - (DASHBOARD_USAGE_DAYS - 1 - i) * DAY_MS).toISOString(),
  );
}

/** One entry per day of `days`, zero where nothing was recorded. */
export function usageFigures(
  days: readonly string[],
  runDays: readonly Pick<StoredRunDay, "day" | "agentMinutes">[],
  calls: readonly Pick<CodeHostCallDay, "day" | "calls">[],
): DashboardUsageDay[] {
  return days.map((day) => ({
    day,
    codeHostCalls: calls.filter((c) => c.day === day).reduce((n, c) => n + c.calls, 0),
    agentMinutes: round(
      runDays.filter((r) => r.day === day).reduce((n, r) => n + (r.agentMinutes ?? 0), 0),
      1,
    ),
  }));
}

/** Several projects' usage summed per day; every list covers the same days. */
export function sumUsage(lists: readonly (readonly DashboardUsageDay[])[]): DashboardUsageDay[] {
  const byDay = new Map<string, DashboardUsageDay>();
  for (const list of lists) {
    for (const u of list) {
      const t = byDay.get(u.day) ?? { day: u.day, codeHostCalls: 0, agentMinutes: 0 };
      t.codeHostCalls += u.codeHostCalls;
      t.agentMinutes = round(t.agentMinutes + u.agentMinutes, 1);
      byDay.set(u.day, t);
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}
