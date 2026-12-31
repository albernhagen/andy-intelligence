import {
  RateLimitReport,
  type EventActor,
  type ProviderKey,
  type QuotaClearResult,
  type QuotaStore,
  type QuotaFreshness,
  type QuotaLevel,
  type QuotaReading,
  type QuotaStatus,
  type QuotaWindow,
  type QuotaWindowStatus,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";

/**
 * Subscription quota (ARCHITECTURE §5, M1.9: Quota capture): turns what a run reports into
 * readings and readings into what the UI shows. The dispatcher stops at the pause level (ADR-0079).
 */

export const QUOTA_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const CLAUDE_SUB_SOURCE = "claude-code-rate-limit-event";

export interface QuotaThresholds {
  warnPct: number;
  pausePct: number;
}

/** §5 default global policy. No Provider documents exist yet; read them here when they do. */
export const CLAUDE_SUB_THRESHOLDS: QuotaThresholds = { warnPct: 70, pausePct: 80 };

const CLAUDE_SUB_WINDOWS: QuotaWindow[] = ["5h", "weekly"];

export type ParsedRateLimits =
  { ok: true; readings: QuotaReading[] } | { ok: false; issues: string[] };

const WINDOW_BY_TYPE: Record<string, QuotaWindow> = { five_hour: "5h", seven_day: "weekly" };

/**
 * One reading per window. `raw` is untrusted; absent or windowless data is "no readings" and
 * a wrong shape is `ok: false`, with issue paths only, so nothing from the payload reaches a log.
 */
export function parseRateLimits(raw: unknown, now: Date): ParsedRateLimits {
  if (raw === undefined || raw === null) return { ok: true, readings: [] };
  const parsed = RateLimitReport.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.code}`),
    };
  }
  const { unifiedWindows, rateLimitType, utilization, resetsAt } = parsed.data;
  const found = new Map<QuotaWindow, { utilization: number; resetsAt?: number | undefined }>();
  // The top-level fields describe only the limiting window; per-window data wins over them.
  const limiting = rateLimitType ? WINDOW_BY_TYPE[rateLimitType] : undefined;
  if (limiting && utilization !== undefined) found.set(limiting, { utilization, resetsAt });
  if (unifiedWindows?.five_hour) found.set("5h", unifiedWindows.five_hour);
  if (unifiedWindows?.seven_day) found.set("weekly", unifiedWindows.seven_day);

  const readings = [...found].map(([window, usage]): QuotaReading => ({
    provider: "claude-sub",
    window,
    usedPct: Math.min(100, Math.round(usage.utilization * 1000) / 10),
    resetsAt: usage.resetsAt ? new Date(usage.resetsAt * 1000).toISOString() : null,
    source: CLAUDE_SUB_SOURCE,
    takenAt: now.toISOString(),
    confidence: "high",
  }));
  return { ok: true, readings };
}

/** How long a window can run, so a report can't claim a reset further off than that. */
const WINDOW_MS: Record<QuotaWindow, number> = {
  "5h": 5 * 60 * 60 * 1000,
  weekly: 7 * 24 * 60 * 60 * 1000,
};
/** Clock and rounding slack when comparing reset times. */
const RESET_TOLERANCE_MS = 5 * 60 * 1000;
/** Usage within one window only rises; this much slack covers rounding between events. */
export const QUOTA_MAX_DROP_PCT = 5;

export type QuotaRejection = "reset_too_far" | "window_mismatch" | "usage_drop";

/** Why a reported reading can't be believed, or null (threat model R24: reports are untrusted). */
export function quotaRejection(
  incoming: QuotaReading,
  stored: QuotaReading | undefined,
  now: Date,
): QuotaRejection | null {
  const nowMs = now.getTime();
  const incomingReset = incoming.resetsAt ? Date.parse(incoming.resetsAt) : null;
  if (incomingReset && incomingReset > nowMs + WINDOW_MS[incoming.window] + RESET_TOLERANCE_MS) {
    return "reset_too_far";
  }
  // An old stored reading can't veto a new one, so a false high can't lock itself in; nor can
  // one Andy discarded (AI-74), so the next real reading after a clear is believed.
  if (!stored || stored.discarded || !isRecent(stored, nowMs)) return null;
  const storedReset = stored.resetsAt ? Date.parse(stored.resetsAt) : null;
  if (storedReset && storedReset <= nowMs) return null; // That window is over.
  if (storedReset && incomingReset && Math.abs(storedReset - incomingReset) > RESET_TOLERANCE_MS) {
    return "window_mismatch";
  }
  return incoming.usedPct < stored.usedPct - QUOTA_MAX_DROP_PCT ? "usage_drop" : null;
}

function isRecent(reading: QuotaReading, nowMs: number): boolean {
  return nowMs - Date.parse(reading.takenAt) <= QUOTA_MAX_AGE_MS;
}

/**
 * The readings dispatch may act on: taken in the last 6 hours (ADR-0079). No run reports while
 * dispatch is idle, so without this limit one false high on the weekly window would stop dispatch
 * for a week; with it, the next run after 6 hours brings a new reading.
 */
export function readingsForDispatch(readings: QuotaReading[], now: Date): QuotaReading[] {
  return readings.filter((r) => !r.discarded && isRecent(r, now.getTime()));
}

/** The readings holding auto-build at the reserve: those `quotaStatus` puts at `pause` for it. */
export function readingsAtReserve(
  readings: QuotaReading[],
  now: Date,
  thresholds: QuotaThresholds = CLAUDE_SUB_THRESHOLDS,
): QuotaReading[] {
  return readingsForDispatch(readings, now).filter(
    (r) => quotaFreshness(r, now) === "fresh" && quotaLevel(r.usedPct, thresholds) === "pause",
  );
}

/** Fresh until the window's reset passes; with no reset time, for 6 hours after it was taken. */
export function quotaFreshness(reading: QuotaReading | undefined, now: Date): QuotaFreshness {
  if (!reading) return "unknown";
  const fresh = reading.resetsAt
    ? now.getTime() <= new Date(reading.resetsAt).getTime()
    : now.getTime() - new Date(reading.takenAt).getTime() <= QUOTA_MAX_AGE_MS;
  return fresh ? "fresh" : "stale";
}

export function quotaLevel(usedPct: number, thresholds: QuotaThresholds): QuotaLevel {
  if (usedPct >= thresholds.pausePct) return "pause";
  return usedPct >= thresholds.warnPct ? "warn" : "ok";
}

function windowStatus(
  window: QuotaWindow,
  reading: QuotaReading | undefined,
  now: Date,
  thresholds: QuotaThresholds,
): QuotaWindowStatus {
  const freshness = quotaFreshness(reading, now);
  const fresh = freshness === "fresh" && reading !== undefined;
  return {
    window,
    freshness,
    level: fresh ? quotaLevel(reading.usedPct, thresholds) : "unknown",
    usedPct: fresh ? reading.usedPct : null,
    resetsAt: reading?.resetsAt ?? null,
    takenAt: reading?.takenAt ?? null,
    source: reading?.source ?? null,
  };
}

const SEVERITY: QuotaLevel[] = ["pause", "warn", "unknown", "ok"];

/** A provider's windows and its worst level. Stale and missing readings both read as unknown. */
export function quotaStatus(
  provider: ProviderKey,
  readings: QuotaReading[],
  now: Date,
  thresholds: QuotaThresholds = CLAUDE_SUB_THRESHOLDS,
  windowsExpected: QuotaWindow[] = CLAUDE_SUB_WINDOWS,
): QuotaStatus {
  // A reading Andy discarded (AI-74) reads as missing: unknown until the next one.
  const windows = windowsExpected.map((w) =>
    windowStatus(
      w,
      readings.find((r) => r.window === w && !r.discarded),
      now,
      thresholds,
    ),
  );
  const level = SEVERITY.find((l) => windows.some((w) => w.level === l)) ?? "unknown";
  return { provider, ...thresholds, level, windows };
}

/**
 * A subscription's level for dispatch (every dispatcher's global cap): its fresh readings (the
 * last 6 hours, ADR-0079) against `thresholds`, as in `quotaStatus`, with one exception (AI-1123,
 * ADR-0434): a window that has never had a reading at all, while every other window reads fresh
 * at `ok`, reads `ok`. Claude Code reports a window's use only in a warning and checks the 5-hour
 * window first, so a 5-hour window that never reported while the weekly one does has raised no
 * warning. A stale or discarded reading still reads `unknown`. `readings` are the latest per
 * window, unfiltered, so a window with no reading at all can be told from a stale one.
 */
export function dispatchLevel(
  provider: ProviderKey,
  readings: QuotaReading[],
  now: Date,
  thresholds: QuotaThresholds = CLAUDE_SUB_THRESHOLDS,
  windowsExpected: QuotaWindow[] = CLAUDE_SUB_WINDOWS,
): QuotaLevel {
  const fresh = readingsForDispatch(readings, now);
  const status = quotaStatus(provider, fresh, now, thresholds, windowsExpected);
  if (status.level !== "unknown") return status.level;
  const neverRead = (w: QuotaWindow) => !readings.some((r) => r.window === w);
  const silentOrOk = status.windows.every((w) => w.level === "ok" || neverRead(w.window));
  return silentOrOk && status.windows.some((w) => w.level === "ok") ? "ok" : "unknown";
}

/**
 * Whether the quota reading shows the usage limit reset since a task failed on it (AI-869,
 * ADR-0326): no window is at the pause level, and some window shows a reset after the failure:
 * its reset time passed after the failure, or a fresh reading taken after it is below the warn
 * level while no window is at the warn level. A stale reading never counts. A reading merely under the pause level is no proof: readings lag the real limit, so 79%
 * just after a failure at the limit is still the same window. No readings: false, so a failure
 * with nothing to read waits for Andy.
 */
export function quotaResetSince(status: QuotaStatus, failedAt: Date, now: Date): boolean {
  // Judged at the default levels, not the status's (AI-1497): readings lag the real limit, so a
  // project's 90% must not count an 85% reading as proof of a reset.
  const windows = status.windows.map((w) => ({
    ...w,
    level: w.usedPct === null ? w.level : quotaLevel(w.usedPct, CLAUDE_SUB_THRESHOLDS),
  }));
  if (windows.some((w) => w.level === "pause")) return false;
  const after = failedAt.getTime();
  // A low reading proves a reset only when no other window is near the limit: the failure may
  // have been on that other window, and windows are read together.
  const nearLimit = windows.some((w) => w.level === "warn");
  return windows.some((w) => {
    const reset = w.resetsAt ? Date.parse(w.resetsAt) : null;
    if (reset !== null && reset > after && reset <= now.getTime()) return true;
    const taken = w.takenAt ? Date.parse(w.takenAt) : null;
    // `ok` is only ever set on a fresh reading (windowStatus), so a stale one never counts.
    return !nearLimit && w.level === "ok" && taken !== null && taken > after;
  });
}

/** The soonest window reset still ahead (AI-869): when to look at the quota again; null: none. */
export function nextQuotaReset(status: QuotaStatus, now: Date): Date | null {
  const ahead = status.windows
    .map((w) => (w.resetsAt ? Date.parse(w.resetsAt) : NaN))
    .filter((ms) => Number.isFinite(ms) && ms > now.getTime());
  return ahead.length > 0 ? new Date(Math.min(...ahead)) : null;
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "quota", ...fields }));
}

/**
 * Andy's clear of a quota idle (AI-74): discards the readings holding auto-build at the reserve, so
 * quota reads unknown until the next reading and dispatch resumes under its other caps. The
 * readings stay, marked with who and when; each clear is kept in the store's history. At most
 * one clear per reading: the store refuses a reading already discarded. It also serves the
 * status the clear acts on (`status`), so the quota panel and MCP `get_quota` read one way.
 */
export class QuotaClearer {
  constructor(
    private readonly store: QuotaStore | null,
    private readonly now: () => Date = () => new Date(),
    /** Dispatches every project again. */
    private readonly wake: () => Promise<void> = async () => {},
    /**
     * The levels dispatch warns and pauses claude-sub at (AI-261: M10.14): the lowest in any
     * project's routing, so every reading holding some project at its reserve is cleared, and
     * the status names a level a project uses (AI-1497).
     */
    private readonly thresholds: () => Promise<QuotaThresholds> = async () => CLAUDE_SUB_THRESHOLDS,
  ) {}

  /**
   * The Claude subscription quota now (AI-286): the latest reading per window, its freshness and
   * level at `thresholds`. One read of the store's latest readings (one per window) and of each
   * project's routing. No store: unknown. `at`: judge the levels at these instead (AI-1497: the
   * "Blocking all work" row's, `stopAllThresholds`).
   */
  async status(at?: QuotaThresholds): Promise<ReturnType<typeof quotaStatus>> {
    const readings = this.store ? await this.store.latest("claude-sub") : [];
    return quotaStatus("claude-sub", readings, this.now(), at ?? (await this.thresholds()));
  }

  /** Owner-only (`clear_quota_idle`, AI-19); `by.email` is recorded on the discarded readings. */
  async clearIdle(by: { actor: EventActor; email: string }): Promise<QuotaClearResult> {
    requireCan(by.actor, "clear_quota_idle", null);
    const now = this.now();
    const held = this.store
      ? readingsAtReserve(await this.store.latest("claude-sub"), now, await this.thresholds())
      : [];
    const cleared =
      this.store && held.length > 0
        ? await this.store.discard(
            "claude-sub",
            held.map((r) => ({ window: r.window, takenAt: r.takenAt })),
            { by: by.email, at: now.toISOString() },
          )
        : [];
    if (cleared.length === 0) {
      throw new DomainError(
        "not_clearable",
        "No quota reading is holding auto-build at the reserve: nothing to clear",
      );
    }
    log("INFO", "quota idle cleared", {
      windows: cleared.map((c) => c.window),
      usedPct: cleared.map((c) => c.usedPct),
    });
    // The clear is committed; a failed wake-up only waits for the next one.
    try {
      await this.wake();
    } catch (err) {
      log("ERROR", "quota clear wake-up failed", { error: String(err) });
    }
    return { cleared };
  }
}
