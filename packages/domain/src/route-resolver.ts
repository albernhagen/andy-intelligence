import type { ProviderKey } from "@andy/contracts";
import {
  TierKey,
  type ProviderRouting,
  type Route,
  type RoutingConfig,
  type RoutedStep,
  type StepGroup,
  stepTierOf,
} from "@andy/contracts";
import { routeProblem } from "./routing-rules";

/**
 * Route resolution (AI-238: M9.6; routing-and-policy.md). Pure: the caller reads the global and
 * project configs from `RoutingConfigStore` (AI-230: M9.3) and passes them in. Quota and spend
 * aren't checked here: `route-fallback.ts` (AI-261: M10.14) walks `routeCandidates` with them.
 */

/** The routing a project runs under: its own config when it has one, else global's defaults. */
export interface EffectiveRouting {
  providers: Record<ProviderKey, ProviderRouting>;
  tiers: Record<TierKey, Route[]>;
  /** Each step group's tier (AI-777): a step runs on its group's (`stepTierOf`). */
  groups: RoutingConfig["groups"];
  /** Each ticket size's tier for `by_size` steps (AI-634); unset reads as `DEFAULT_SIZE_TIERS`. */
  sizeTiers?: RoutingConfig["sizeTiers"];
}

const sameRoute = (a: Route, b: Route) =>
  a.harness === b.harness && a.provider === b.provider && a.model === b.model;

/**
 * Providers a project always has on, whatever its config or global says (AI-435, ADR-0175):
 * project AI keeps the Claude API on for chat (Andy, 2026-12-01). A save turning one off is
 * refused; a read shows it on.
 */
export const ALWAYS_ON_PROVIDERS: Readonly<Record<string, readonly ProviderKey[]>> = {
  ai: ["claude-api"],
};

/** The providers `projectId` must keep on; empty for global and most projects. */
export function alwaysOnProviders(projectId: string | null): readonly ProviderKey[] {
  return projectId === null ? [] : (ALWAYS_ON_PROVIDERS[projectId] ?? []);
}

/** `providers` with `projectId`'s always-on providers switched on (levels kept). */
export function withAlwaysOn(
  projectId: string | null,
  providers: Record<ProviderKey, ProviderRouting>,
): Record<ProviderKey, ProviderRouting> {
  const keys = alwaysOnProviders(projectId);
  if (keys.every((k) => providers[k].enabled)) return providers;
  const next = { ...providers };
  for (const k of keys) next[k] = { ...next[k], enabled: true };
  return next;
}

/**
 * Project routing is set per project (AI-435, ADR-0175): a project with its own config runs on
 * exactly that config (providers, tier routes, step tiers); one without runs on global, which
 * only supplies the defaults. Global is no longer a ceiling (spend caps still are). `projectId`
 * applies the project's always-on providers; it defaults to the project config's own id.
 */
export function effectiveRouting(
  global: RoutingConfig,
  project: RoutingConfig | null,
  projectId: string | null = project?.projectId ?? null,
): EffectiveRouting {
  const base = project ?? global;
  return {
    providers: withAlwaysOn(projectId, base.providers),
    tiers: base.tiers,
    groups: base.groups,
    sizeTiers: base.sizeTiers,
  };
}

/** A route not taken, and why. */
export interface SkippedRoute {
  route: Route;
  reason: string;
}

export type ResolvedRoute =
  | { route: Route; tier: TierKey; skipped: SkippedRoute[] }
  | { route: null; tier: TierKey; skipped: SkippedRoute[] };

const label = (r: Route) => `${r.harness}/${r.provider}/${r.model}`;

/**
 * Why `route` would be skipped with these providers, or null: its provider is off, or it can't
 * run (`routeProblem`). The settings page shows the same reason (AI-243: M9.8).
 */
export function routeSkipReason(
  route: Route,
  providers: Record<ProviderKey, ProviderRouting>,
): string | null {
  if (!providers[route.provider].enabled) return `provider ${route.provider} is off`;
  return routeProblem(route);
}

/** Why `route` can't run under `routing`, or null. */
function unusable(route: Route, routing: EffectiveRouting): string | null {
  return routeSkipReason(route, routing.providers);
}

/** A pin must be one of the routes some tier of the project's routing allows. */
function pinProblem(pin: Route, routing: EffectiveRouting): string | null {
  const allowed = TierKey.options.some((k) => routing.tiers[k].some((r) => sameRoute(r, pin)));
  return allowed ? unusable(pin, routing) : "not a route in this project's routing";
}

/** How a skipped pinned route's reason starts (AI-868 tells a model pin refusal by it). */
export const PIN_SKIP_PREFIX = "the ticket's model pin:";

/** A route a step may try, with why it can't run (null: it can) (AI-261: M10.14). */
export interface RouteCandidate {
  route: Route;
  problem: string | null;
}

/**
 * The routes a step tries, in order, each with its problem. Its tier is the step's
 * (its group's, `stepTierOf`), or the ticket's (`ticketTier`, from size or pin) when the step is `by_size`. On
 * a `by_size` step a ticket's `modelPin` comes first; it can run only if it is usable and is a
 * route of some tier in `routing` (so a pin can't reach a model the project's routing leaves
 * out). Then the tier's routes in order.
 */
export function routeCandidates(
  step: RoutedStep,
  ticketTier: TierKey,
  routing: EffectiveRouting,
  pin?: Route,
): { tier: TierKey; candidates: RouteCandidate[] } {
  const stepTier = stepTierOf(routing, step);
  const tier = stepTier === "by_size" ? ticketTier : stepTier;
  const pinned: RouteCandidate[] = [];
  if (pin && stepTier === "by_size") {
    const problem = pinProblem(pin, routing);
    pinned.push({ route: pin, problem: problem && `${PIN_SKIP_PREFIX} ${problem}` });
  }
  const tierRoutes = routing.tiers[tier].map((route) => ({
    route,
    problem: unusable(route, routing),
  }));
  return { tier, candidates: [...pinned, ...tierRoutes] };
}

/**
 * The route a step runs on: the first candidate that can run, with every route passed over
 * before it and its reason. `route: null` when none can: the caller refuses to start.
 */
export function resolveRoute(
  step: RoutedStep,
  ticketTier: TierKey,
  routing: EffectiveRouting,
  pin?: Route,
): ResolvedRoute {
  const { tier, candidates } = routeCandidates(step, ticketTier, routing, pin);
  const skipped: SkippedRoute[] = [];
  for (const { route, problem } of candidates) {
    if (problem === null) return { route, tier, skipped };
    skipped.push({ route, reason: problem });
  }
  return { route: null, tier, skipped };
}

/** One line for a ticket comment or a refusal: each skipped route and its reason. */
export function skippedText(skipped: SkippedRoute[]): string {
  return skipped.map((s) => `${label(s.route)} skipped: ${s.reason}`).join("; ");
}

/**
 * The subscription route a GitHub workflow of `group` runs on (AI-1046): the system security
 * review runs in the repo's own workflow on its subscription token, so only a usable
 * `claude-code` / `claude-sub` route of the group's tier can serve it. `by_size` reads as strong
 * (no ticket). `route: null` when the tier has none; the workflow then keeps its own default.
 */
export function resolveWorkflowRoute(group: StepGroup, routing: EffectiveRouting): ResolvedRoute {
  const groupTier = routing.groups[group];
  const tier: TierKey = groupTier === "by_size" ? "strong" : groupTier;
  const skipped: SkippedRoute[] = [];
  for (const route of routing.tiers[tier]) {
    const problem =
      route.harness !== "claude-code" || route.provider !== "claude-sub"
        ? "the workflow runs Claude Code on the repo's subscription token"
        : unusable(route, routing);
    if (problem === null) return { route, tier, skipped };
    skipped.push({ route, reason: problem });
  }
  return { route: null, tier, skipped };
}
