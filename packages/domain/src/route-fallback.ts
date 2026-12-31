import {
  ProviderKey,
  type ProviderRouting,
  type QuotaLevel,
  type QuotaReading,
  type QuotaStore,
  type QuotaWindow,
  type Route,
} from "@andy/contracts";
import {
  dispatchLevel,
  nextQuotaReset,
  quotaFreshness,
  quotaStatus,
  readingsForDispatch,
  type QuotaThresholds,
} from "./quota";
import type { EffectiveRouting, RouteCandidate, SkippedRoute } from "./route-resolver";
import { PROVIDER_BILLING } from "./provider-billing";

/**
 * Quota-aware route fallback (AI-261: M10.14, routing-and-policy.md). Pure: dispatch reads the
 * quota readings and the spend gate, and this walks the resolver's routes in order with them:
 *
 * - A subscription route whose provider has a fresh reading at or past its pause level is
 *   skipped, so the reserve (20% by default) stays for Andy.
 * - A pay_per_use route the spend gate would refuse (a cap, no price, no ledger) is skipped,
 *   never started.
 * - A subscription route with a stale or missing reading is `unknown`: a later usable route is
 *   preferred. With none, the first unknown one runs (ADR-0079: unknown doesn't stop dispatch),
 *   unless a route before it was skipped at its pause level: past a reserve that is known to be
 *   reached, an unread one fails closed.
 *
 * Every route not taken is returned with its reason, for the run (`Run.routeSkips`).
 */

/** Why dispatch idles when no route is left (ADR-0079, AI-248). */
export type FallbackIdle = "quota_reserve" | "spend_cap";

/** What dispatch knows about one route that the resolver found usable. */
export type RouteAvailability =
  | { kind: "ok" }
  | { kind: "unknown"; reason: string }
  | { kind: "skip"; reason: string; idle: FallbackIdle };

export type FallbackResult =
  | { route: Route; skipped: SkippedRoute[] }
  /** `idle` null: every route was unusable for a routing reason (provider off, can't run). */
  | { route: null; skipped: SkippedRoute[]; idle: FallbackIdle | null };

/** Each subscription's quota windows (ARCHITECTURE §5). */
export const QUOTA_WINDOWS: Record<ProviderKey, QuotaWindow[]> = {
  "claude-sub": ["5h", "weekly"],
  // AI-260: pay-per-use on an API key: held by the spend caps, no subscription windows.
  "claude-api": [],
};

/**
 * Walks `candidates` (from `routeCandidates`) in order and returns the first route that may run
 * now. `availability` is asked only for routes the resolver found usable, one at a time, and not
 * past the route taken (each paid check reads the spend ledger).
 */
export async function chooseRoute(
  candidates: RouteCandidate[],
  availability: (route: Route) => Promise<RouteAvailability>,
): Promise<FallbackResult> {
  const tried: (SkippedRoute & { unknown?: true; idle?: FallbackIdle })[] = [];
  for (const { route, problem } of candidates) {
    if (problem !== null) {
      tried.push({ route, reason: problem });
      continue;
    }
    const a = await availability(route);
    if (a.kind === "ok") {
      return {
        route,
        skipped: tried
          .map((t) =>
            t.unknown ? { route: t.route, reason: `${t.reason}; preferred a route with room` } : t,
          )
          .map(plain),
      };
    }
    if (a.kind === "unknown") tried.push({ route, reason: a.reason, unknown: true });
    else tried.push({ route, reason: a.reason, idle: a.idle });
  }
  const firstIdle = tried.find((t) => t.idle)?.idle ?? null;
  const unknown = tried.find((t) => t.unknown);
  const pastReserve = tried.some((t) => t.idle === "quota_reserve");
  if (unknown && !pastReserve) {
    return { route: unknown.route, skipped: tried.filter((t) => t !== unknown).map(plain) };
  }
  const skipped = tried.map((t) =>
    t.unknown
      ? { route: t.route, reason: `${t.reason}; not used past a reserve already reached` }
      : t,
  );
  // An unknown route held back past a reserve idles like the reserve it sits behind.
  return { route: null, skipped: skipped.map(plain), idle: firstIdle };
}

const plain = (s: SkippedRoute): SkippedRoute => ({ route: s.route, reason: s.reason });

/**
 * A subscription's level for dispatch: its fresh readings (the last 6 hours, ADR-0079) against
 * its warn and pause levels in the project's routing. A window with no fresh reading makes it
 * `unknown` unless another is at warn or pause, as in `quotaStatus`: never assume headroom
 * (routing-and-policy.md).
 *
 * One exception (AI-1123, ADR-0434): a window that has never had a reading at all, while every
 * other window reads fresh at `ok`, reads `ok`. Claude Code reports a window's use only in a
 * warning and checks the 5-hour window first, so a 5-hour window that never reported while the
 * weekly one does has raised no warning. A stale or discarded reading still reads `unknown`.
 */
export function subscriptionLevel(
  provider: ProviderKey,
  readings: QuotaReading[],
  routing: ProviderRouting,
  now: Date,
): QuotaLevel {
  const thresholds = { warnPct: routing.warnPct, pausePct: routing.pausePct };
  return dispatchLevel(provider, readings, now, thresholds, QUOTA_WINDOWS[provider]);
}

/**
 * Each enabled subscription's level under `routing` (`subscriptionLevel`), from the latest
 * readings; empty without a quota store (every level unknown). Used by dispatch and by the
 * digest summary's start (AI-323).
 */
export async function subscriptionQuotaLevels(
  store: Pick<QuotaStore, "latest"> | null,
  routing: EffectiveRouting,
  now: Date,
): Promise<Partial<Record<ProviderKey, QuotaLevel>>> {
  if (!store) return {};
  const subscriptions = ProviderKey.options.filter(
    (p) => routing.providers[p].enabled && PROVIDER_BILLING[p] === "subscription",
  );
  const levels = await Promise.all(
    subscriptions.map(async (p) => {
      const readings = await store.latest(p);
      return [p, subscriptionLevel(p, readings, routing.providers[p], now)] as const;
    }),
  );
  return Object.fromEntries(levels);
}

/** Quota use (percent of the cap) at which no new build starts (AI-849). */
export const QUOTA_BRAKE_PCT = 90;

/**
 * Whether any enabled subscription has a fresh reading at or above `QUOTA_BRAKE_PCT` of its cap
 * (AI-849). No store or no fresh reading is not a brake: stale quota already reads unknown.
 * Throws when a reading fails; the caller starts nothing and logs.
 */
export async function quotaBrakeReached(
  store: Pick<QuotaStore, "latest"> | null,
  routing: EffectiveRouting,
  now: Date,
): Promise<boolean> {
  if (!store) return false;
  const subscriptions = ProviderKey.options.filter(
    (p) => routing.providers[p].enabled && PROVIDER_BILLING[p] === "subscription",
  );
  for (const p of subscriptions) {
    const fresh = readingsForDispatch(await store.latest(p), now).filter(
      (r) => quotaFreshness(r, now) === "fresh",
    );
    if (fresh.some((r) => r.usedPct >= QUOTA_BRAKE_PCT)) return true;
  }
  return false;
}

/**
 * What dispatch knows about a route: a subscription by its provider's level (`levels`; absent
 * is unknown), a pay_per_use route by the spend gate's preview (`spendRefusal`: null when it
 * would allow the task, else why not).
 */
export function routeAvailability(
  levels: Partial<Record<ProviderKey, QuotaLevel>>,
  providers: Record<ProviderKey, ProviderRouting>,
  spendRefusal: (route: Route) => Promise<string | null>,
): (route: Route) => Promise<RouteAvailability> {
  return async (route) => {
    const provider = route.provider;
    if (PROVIDER_BILLING[provider] === "pay_per_use") {
      const refusal = await spendRefusal(route);
      return refusal === null
        ? { kind: "ok" }
        : { kind: "skip", reason: refusal, idle: "spend_cap" };
    }
    const level = levels[provider] ?? "unknown";
    if (level === "pause") {
      const pausePct = providers[provider].pausePct;
      return {
        kind: "skip",
        reason: `${provider} quota is at its pause level (${pausePct}% used), keeping the reserve`,
        idle: "quota_reserve",
      };
    }
    if (level === "unknown") {
      return { kind: "unknown", reason: `${provider} quota reading is stale or missing` };
    }
    return { kind: "ok" };
  };
}

const SEVERITY: QuotaLevel[] = ["pause", "warn", "unknown", "ok"];

/**
 * The quota level the dispatch caps act on (`mayDispatch`), across the providers on in the
 * project's routing. `pause` only when some provider is at its pause level and no other has a
 * reading with room (so the fallback above has nowhere to go); else the worst level of the
 * rest, so `warn` keeps its one-task cap. A pay_per_use provider counts as `ok` here: the spend
 * gate decides per task. With only claude-sub on (the default), this is claude-sub's level, as
 * before.
 */
export function dispatchQuotaLevel(
  levels: Partial<Record<ProviderKey, QuotaLevel>>,
  providers: Record<ProviderKey, ProviderRouting>,
): QuotaLevel {
  const on = (Object.keys(providers) as ProviderKey[])
    .filter((p) => providers[p].enabled)
    .map((p): QuotaLevel =>
      PROVIDER_BILLING[p] === "pay_per_use" ? "ok" : (levels[p] ?? "unknown"),
    );
  if (on.length === 0) return "unknown";
  const withRoom = on.filter((l) => l === "ok" || l === "warn");
  if (on.includes("pause") && withRoom.length === 0) return "pause";
  const rest: QuotaLevel[] = on.filter((l) => l !== "pause");
  return SEVERITY.find((l) => rest.includes(l)) ?? "unknown";
}

/**
 * The quota level update-from-main and fix tasks start by (AI-1497): claude-sub's under the
 * project's routing, as for builds. Their start takes the step's first route with no quota
 * fallback, so claude-sub at its pause level holds them even while claude-api has room (a build
 * would move there). With claude-sub off, the other providers' level. No store: unknown.
 */
export async function syncFixQuotaLevel(
  store: Pick<QuotaStore, "latest"> | null,
  routing: EffectiveRouting,
  now: Date,
): Promise<QuotaLevel> {
  if (!store) return "unknown";
  const levels = await subscriptionQuotaLevels(store, routing, now);
  return levels["claude-sub"] ?? dispatchQuotaLevel(levels, routing.providers);
}

/** A project's effective providers, and whether it can start work at all. */
type ProjectProviders = Pick<EffectiveRouting, "providers"> & {
  paused: boolean;
  buildEnabled: boolean;
};

const enabledProviders = (provider: ProviderKey, projects: ProjectProviders[]) =>
  projects.map((p) => p.providers[provider]).filter((p) => p.enabled);

const activeProviders = (provider: ProviderKey, projects: ProjectProviders[]) =>
  enabledProviders(
    provider,
    projects.filter((p) => !p.paused && p.buildEnabled),
  );

/**
 * The lowest warn and pause levels `provider` has in the projects that can start work with it (not
 * paused, builds on, the provider on in its routing), else in any project that has it on: the readings at that pause level hold at least one project at its
 * reserve, so clearing a quota idle (AI-74) discards them all, and the quota status names that
 * level (AI-1497). With none, the §5 defaults.
 */
export function lowestThresholds(
  provider: ProviderKey,
  projects: ProjectProviders[],
  fallback: QuotaThresholds,
): QuotaThresholds {
  const active = activeProviders(provider, projects);
  const on = active.length > 0 ? active : enabledProviders(provider, projects);
  if (on.length === 0) return fallback;
  return {
    warnPct: Math.min(...on.map((p) => p.warnPct)),
    pausePct: Math.min(...on.map((p) => p.pausePct)),
  };
}

/**
 * The levels at which `provider` stops work everywhere (AI-1497), for the "Blocking all work"
 * row: the highest in any project that can start work (not paused, builds on, the provider on in
 * its routing), so usage at or past the pause level means each of them is at its own. Null: no
 * project can start work on it, so its quota blocks nothing.
 */
export function stopAllThresholds(
  provider: ProviderKey,
  projects: ProjectProviders[],
): QuotaThresholds | null {
  const active = activeProviders(provider, projects);
  if (active.length === 0) return null;
  return {
    warnPct: Math.max(...active.map((p) => p.warnPct)),
    pausePct: Math.max(...active.map((p) => p.pausePct)),
  };
}

/**
 * When a project's quota wait ends (AI-1497): the soonest window reset ahead while the project's
 * own routing holds its update and fix tasks (`syncFixQuotaLevel` is `pause`); null otherwise.
 */
export async function quotaHeldUntil(
  store: Pick<QuotaStore, "latest"> | null,
  routing: EffectiveRouting,
  now: Date,
): Promise<Date | null> {
  if (!store || (await syncFixQuotaLevel(store, routing, now)) !== "pause") return null;
  return nextQuotaReset(quotaStatus("claude-sub", await store.latest("claude-sub"), now), now);
}
