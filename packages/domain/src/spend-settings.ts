import {
  DEFAULT_SPEND_CAPS,
  PLATFORM_MONTHLY_TARGET_MICRO_USD,
  PlatformMonth,
  ProjectSpendCaps,
  SpendCaps,
  type EffectiveSpendCaps,
  type HostingCost,
  type SpendSoFar,
} from "@andy/contracts";
import { effectiveCaps } from "./spend-caps";

/**
 * Spend caps settings (AI-249: M10.8): what Andy sees and may set. A project's caps can only be
 * lower than the global ones (ADR-0129); a higher one is refused with the reason, never stored.
 * The global caps come from `GlobalSpendCaps` (AI-276): stored, or the code defaults.
 */

const FIELDS = [
  ["dailyMicroUsd", "daily"],
  ["monthlyMicroUsd", "monthly"],
  ["perTaskMicroUsd", "per-task"],
] as const;

/** `$5.00` from 5,000,000 micro-dollars; whole cents, rounded down, never floats in storage. */
export function formatMicroUsd(microUsd: number): string {
  const cents = Math.floor(microUsd / 10_000);
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
}

/** Why `project`'s caps can't be stored under `global`: one reason per cap above its ceiling. */
export function projectCapsRefusal(global: SpendCaps, project: ProjectSpendCaps): string[] {
  const g = SpendCaps.parse(global);
  const p = ProjectSpendCaps.parse(project);
  return FIELDS.flatMap(([field, name]) => {
    const own = p[field];
    if (own === null || own === undefined || own <= g[field]) return [];
    return [
      `the project's ${name} cap ${formatMicroUsd(own)} is above the global ${name} cap ${formatMicroUsd(g[field])}; a project can only lower it`,
    ];
  });
}

export interface SpendView {
  global: { caps: SpendCaps; source: "default" | "stored"; updatedAt: string | null };
  /** The project's own caps as stored; a missing field takes the global value. */
  project: ProjectSpendCaps;
  /** What a paid call in this project is checked against. */
  effective: EffectiveSpendCaps;
  /** Spent in the current UTC day and month; null when the ledger can't be read (unknown). */
  spent: SpendSoFar | null;
  /** This month's platform cost (models + hosting) against the $20 target (AI-1351). */
  platform: PlatformMonth;
}

export function spendView(
  project: ProjectSpendCaps | null | undefined,
  spent: SpendSoFar | null,
  global: { caps: SpendCaps; source: "default" | "stored"; updatedAt: string | null } = {
    caps: DEFAULT_SPEND_CAPS,
    source: "default",
    updatedAt: null,
  },
  hosting: HostingCost | null = null,
  now: Date = new Date(),
): SpendView {
  const own = ProjectSpendCaps.parse(project ?? {});
  const caps = SpendCaps.parse(global.caps);
  return {
    global: { caps, source: global.source, updatedAt: global.updatedAt },
    project: own,
    effective: effectiveCaps(caps, own),
    spent,
    platform: platformMonth(spent?.global.monthMicroUsd ?? null, hosting, now),
  };
}

/** The cloud billing account's time zone: budget reports name their month in it. */
const BILLING_TIME_ZONE = "America/Los_Angeles";

/** `now`'s month (YYYY-MM) in the billing account's time zone. */
export function billingMonth(now: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: BILLING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}`;
}

/**
 * This month's platform cost (AI-1351): model spend for all projects (UTC month, as the ledger
 * counts it) plus the latest hosting report, if it is for the current billing month (Pacific, as
 * the budget counts it). A report from an earlier month counts as none yet, so the first days of
 * a month show "not reported yet" rather than last month's figure or $0. The total is null while
 * model spend is unknown: hosting alone would understate it.
 */
export function platformMonth(
  modelsMicroUsd: number | null,
  hosting: HostingCost | null,
  now: Date,
): PlatformMonth {
  const month = now.toISOString().slice(0, 7);
  const current = hosting?.month === billingMonth(now) ? hosting : null;
  return PlatformMonth.parse({
    month,
    modelsMicroUsd,
    hostingMicroUsd: current?.costMicroUsd ?? null,
    hostingReportedAt: current?.reportedAt ?? null,
    totalMicroUsd: modelsMicroUsd === null ? null : modelsMicroUsd + (current?.costMicroUsd ?? 0),
    targetMicroUsd: PLATFORM_MONTHLY_TARGET_MICRO_USD,
  });
}
