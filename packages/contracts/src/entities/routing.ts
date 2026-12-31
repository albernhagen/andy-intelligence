import { z } from "zod";
import { ProviderKey, Route, RoutedStep, Size, TierKey, Timestamp } from "./common";

/**
 * Model routing config (AI-230: M9.3; since ADR-0273 Claude only). One stored document for
 * global, and at most one per project: which providers are on and their quota levels, each
 * tier's ordered routes, and which tier each step group uses (AI-777). Storage and shape only: route
 * compatibility (M9.4), project narrowing and route choice (M9.6) live in @andy/domain.
 */

/** Caps (ADR-0028): a tier tries at most this many routes. */
export const ROUTING_LIMITS = { routesPerTier: 5 } as const;

/**
 * A project id: the project key lowercased (`projectIdFor`), so never a `/` that would split a
 * stored document's path.
 */
export const RoutingProjectId = z.string().regex(/^[a-z][a-z0-9]{0,9}$/);

const Pct = z.number().min(0).max(100);

/**
 * One provider's switch and quota levels (routing-and-policy.md). Stored configs may still carry
 * `dailyTaskLimit` (the Google subscription's) and `chat` (chat on the subscription, AI-461): both
 * were removed (ADR-0273) and are dropped on read.
 */
export const ProviderRouting = z
  .object({
    enabled: z.boolean(),
    reservePct: Pct,
    warnPct: Pct,
    pausePct: Pct,
  })
  .refine((p) => p.warnPct <= p.pausePct, { message: "warnPct must not exceed pausePct" });
export type ProviderRouting = z.infer<typeof ProviderRouting>;

/** A tier's routes, first choice first. */
export const TierRoutes = z.array(Route).min(1).max(ROUTING_LIMITS.routesPerTier);
export type TierRoutes = z.infer<typeof TierRoutes>;

/** A step's tier, or `by_size`: the ticket's tier from its size or pin (`tierFor`). */
export const StepTier = z.union([TierKey, z.literal("by_size")]);
export type StepTier = z.infer<typeof StepTier>;

/**
 * Providers added after routing configs were first stored (AI-260: the API-key Claude provider,
 * pay-per-use, held by spend caps). A stored config without one reads it as this entry: off.
 */
export const LATER_PROVIDERS = {
  "claude-api": { enabled: false, reservePct: 0, warnPct: 70, pausePct: 80 },
} as const;

/** Only the known keys of a stored map: a removed option (ADR-0273) is dropped on read. */
function knownKeys(v: object, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(v).filter(([k]) => keys.includes(k)));
}

const isMap = (v: unknown): v is object => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Each provider's switch and levels. Stored configs may name the removed Google subscription and
 * OpenRouter (ADR-0273); they are dropped. A save request reuses it.
 */
export const RoutingProviders = z.preprocess(
  (v) => (isMap(v) ? { ...LATER_PROVIDERS, ...knownKeys(v, ProviderKey.options) } : v),
  z.record(ProviderKey, ProviderRouting),
);

/**
 * The one agent tool a tier's route runs on (ADR-0273). `direct` is a chat turn's harness only.
 */
export const TIER_HARNESS = "claude-code" as const;

/** A stored route that names a removed option (ADR-0273): any other harness or provider. */
const isRemovedRoute = (r: unknown) =>
  !isMap(r) ||
  !("harness" in r) ||
  r.harness !== TIER_HARNESS ||
  !("provider" in r) ||
  !ProviderKey.options.includes(r.provider as ProviderKey);

/**
 * Each tier's routes. A stored route that names a removed option is dropped on read; a tier left
 * with none falls back to its default route, so older documents still load (ADR-0273).
 */
const Tiers = z.preprocess(
  (v) =>
    isMap(v)
      ? Object.fromEntries(
          Object.entries(v).map(([tier, routes]) => {
            if (!Array.isArray(routes)) return [tier, routes];
            const kept = routes.filter((r) => !isRemovedRoute(r));
            const fallback = TierKey.safeParse(tier);
            return [
              tier,
              kept.length === 0 && routes.length > 0 && fallback.success
                ? claudeTier(fallback.data)
                : kept,
            ];
          }),
        )
      : v,
  z.record(TierKey, TierRoutes),
);

/**
 * Step groups (AI-777, ADR-0289): Models sets one tier per group, and every step in a group runs
 * on it. `chat` is the chat box and refining a new ticket; `planning` drafts plans, briefs, epics
 * and tickets; `building` changes code; `reviewing` reads PRs and releases; `weekly-reviews`
 * (AI-1046) is the weekly architecture, design, product and system security reviews and their
 * summary, on frontier by default.
 */
export const StepGroup = z.enum(["chat", "planning", "building", "reviewing", "weekly-reviews"]);
export type StepGroup = z.infer<typeof StepGroup>;

/**
 * Each routed step's group, sorted by step name (AI-1207). History-only steps keep a group so stored
 * configs still upgrade.
 */
export const STEP_GROUP_OF = {
  "architecture-review": "weekly-reviews",
  "brief-chat": "planning",
  build: "building",
  chat: "chat",
  "design-review": "weekly-reviews",
  "draft-brief": "planning",
  "epic-chat": "planning",
  "first-fill": "planning",
  fix: "building",
  ideate: "planning",
  "ideate-chat": "planning",
  improve: "weekly-reviews",
  integrate: "reviewing",
  "live-check": "reviewing",
  "merged-pr-audit": "weekly-reviews",
  "milestone-chat": "planning",
  "milestone-review": "weekly-reviews",
  plan: "planning",
  "plan-chat": "planning",
  "plan-epic": "planning",
  "plan-project": "planning",
  "preview-check": "reviewing",
  "product-review": "weekly-reviews",
  refine: "planning",
  "refine-chat": "chat",
  review: "reviewing",
  summarize: "reviewing",
  "summary-chat": "weekly-reviews",
  sync: "building",
  verify: "reviewing",
} as const satisfies Record<RoutedStep, StepGroup>;

/** Each group's tier until Andy changes it (the AI-765 design). */
export const DEFAULT_GROUP_TIERS = {
  chat: "strong",
  planning: "strong",
  building: "by_size",
  reviewing: "strong",
  "weekly-reviews": "frontier",
} as const satisfies Record<StepGroup, StepTier>;

/**
 * Groups added after AI-777's upgrade from per-step tiers: a config stored with per-step `steps`
 * reads them at their default, not at their steps' old tiers (AI-1046: frontier everywhere). Their
 * steps still count toward the group they were in then, so an old config's groups read unchanged.
 */
const GROUPS_AFTER_STEPS: readonly StepGroup[] = ["weekly-reviews"];
const STEPS_GROUP_AT_UPGRADE: Record<RoutedStep, StepGroup> = {
  ...STEP_GROUP_OF,
  "milestone-review": "reviewing",
  "architecture-review": "reviewing",
  "design-review": "reviewing",
  "product-review": "reviewing",
  // AI-1068: added after the upgrade, so no stored per-step config names it (no legacy tier).
  "merged-pr-audit": "weekly-reviews",
  "summary-chat": "reviewing",
  // AI-1117: added after the upgrade too.
  improve: "weekly-reviews",
};

export type GroupTiers = Record<StepGroup, StepTier>;

/** The tier a step runs on: its group's. */
export function stepTierOf(routing: { groups: GroupTiers }, step: RoutedStep): StepTier {
  return routing.groups[STEP_GROUP_OF[step]];
}

/**
 * Before AI-777 a config stored one tier per step (`steps`). Steps added later than a stored
 * config read with these tiers, so the upgrade counts them as the step-level config did.
 */
const LEGACY_STEP_TIERS: Partial<Record<RoutedStep, StepTier>> = {
  refine: "fast",
  plan: "by_size",
  build: "by_size",
  review: "fast",
  verify: "fast",
  integrate: "fast",
  "preview-check": "fast",
  sync: "by_size",
  "plan-project": "strong",
  ideate: "strong",
  summarize: "fast",
  "plan-epic": "strong",
  "draft-brief": "strong",
  "first-fill": "strong",
  "brief-chat": "strong",
  "plan-chat": "strong",
  "ideate-chat": "strong",
  "milestone-chat": "strong",
  fix: "by_size",
  "refine-chat": "strong",
  "milestone-review": "strong",
  "epic-chat": "strong",
  "architecture-review": "strong",
  "design-review": "strong",
  "product-review": "strong",
  "summary-chat": "strong",
  chat: "strong",
};

/**
 * A stored per-step map upgraded to group tiers (AI-777): each group takes its steps' most common
 * tier. A tie goes to the group's default when it is among the tied, else to the first tied tier
 * in `StepTier` order (by size, frontier, strong, fast, cheap).
 */
export function groupTiersFromSteps(steps: Record<string, unknown>): GroupTiers {
  const order: StepTier[] = ["by_size", ...TierKey.options];
  const counts = new Map<StepGroup, Map<StepTier, number>>();
  for (const step of RoutedStep.options) {
    const stored = StepTier.safeParse(steps[step]);
    const tier = stored.success ? stored.data : LEGACY_STEP_TIERS[step];
    if (!tier) continue;
    const group = STEPS_GROUP_AT_UPGRADE[step];
    const byTier = counts.get(group) ?? new Map<StepTier, number>();
    byTier.set(tier, (byTier.get(tier) ?? 0) + 1);
    counts.set(group, byTier);
  }
  const pick = (group: StepGroup): StepTier => {
    const byTier = counts.get(group);
    if (!byTier || GROUPS_AFTER_STEPS.includes(group)) return DEFAULT_GROUP_TIERS[group];
    const top = Math.max(...byTier.values());
    const tied = order.filter((t) => byTier.get(t) === top);
    const fallback = DEFAULT_GROUP_TIERS[group];
    return tied.includes(fallback) ? fallback : (tied[0] ?? fallback);
  };
  return Object.fromEntries(StepGroup.options.map((g) => [g, pick(g)])) as GroupTiers;
}

/** Each group's tier; a missing group reads as its default. */
export const GroupTierMap = z.preprocess(
  (v) => (isMap(v) ? { ...DEFAULT_GROUP_TIERS, ...knownKeys(v, StepGroup.options) } : v),
  z.record(StepGroup, StepTier),
);

/**
 * A stored config read for its groups (AI-777): `groups` when it has them, else its per-step
 * `steps` upgraded (`groupTiersFromSteps`), else the defaults. The removed per-step `steps` and
 * inline-or-agent `modes` (ADR-0207, superseded by ADR-0289) are dropped.
 */
function upgradeStoredConfig(v: unknown): unknown {
  if (!isMap(v)) return v;
  const { steps, modes: _modes, ...rest } = v as Record<string, unknown>;
  if ("groups" in rest && rest.groups !== undefined) return rest;
  return {
    ...rest,
    groups: isMap(steps)
      ? groupTiersFromSteps(steps as Record<string, unknown>)
      : { ...DEFAULT_GROUP_TIERS },
  };
}

/**
 * Which tier a ticket of each size runs on when its step is `by_size` (AI-634): ADR-0058's
 * mapping as the default (S fast, M and L strong). A ticket or epic tier pin still wins.
 */
export const DEFAULT_SIZE_TIERS = {
  S: "fast",
  M: "strong",
  L: "strong",
} as const satisfies Record<Size, TierKey>;

/** Each size's tier; unset (configs stored before AI-634) or a missing size reads as its default. */
const SizeTiers = z.preprocess(
  (v) =>
    v === undefined
      ? { ...DEFAULT_SIZE_TIERS }
      : v && typeof v === "object" && !Array.isArray(v)
        ? { ...DEFAULT_SIZE_TIERS, ...v }
        : v,
  z.record(Size, TierKey),
);
export type SizeTiers = Record<Size, TierKey>;

/** Every field but the scope and the store's stamp: what `put` takes. */
const routingFields = {
  providers: RoutingProviders,
  tiers: Tiers,
  /** Each step group's tier (AI-777). */
  groups: GroupTierMap,
  /** Each ticket size's tier for `by_size` steps (AI-634). */
  sizeTiers: SizeTiers,
};

const scopeFields = {
  scope: z.enum(["global", "project"]),
  /** The project's id for `project`, null for `global`. */
  projectId: RoutingProjectId.nullable(),
};

type Scoped = { scope: "global" | "project"; projectId: string | null };

const scopeMatches = (c: Scoped) => (c.scope === "project") === (c.projectId !== null);

/** A config to store; the store stamps `updatedAt`. */
export const RoutingConfigInput = z.preprocess(
  upgradeStoredConfig,
  z.object({ ...scopeFields, ...routingFields }).refine(scopeMatches, {
    message: "projectId must be set for project scope and null for global",
  }),
);
export type RoutingConfigInput = z.infer<typeof RoutingConfigInput>;

/** A stored config. `updatedAt` null: never stored (the global default). */
export const RoutingConfig = z.preprocess(
  upgradeStoredConfig,
  z
    .object({ ...scopeFields, ...routingFields, updatedAt: Timestamp.nullable() })
    .refine(scopeMatches, {
      message: "projectId must be set for project scope and null for global",
    }),
);
export type RoutingConfig = z.infer<typeof RoutingConfig>;

/**
 * Each model family's default model per tier (AI-508, Andy 2026-12-03): one row per provider
 * family, so another provider can add its comparable tiers later. Claude's are Claude Code
 * aliases, which the weekly model refresh moves to each family's newest version (AI-477).
 */
export const DEFAULT_TIER_MODELS = {
  claude: { frontier: "fable", strong: "opus", fast: "sonnet", cheap: "haiku" },
} as const satisfies Record<string, Record<TierKey, string>>;

function claudeTier(tier: TierKey) {
  return [
    { harness: TIER_HARNESS, provider: "claude-sub", model: DEFAULT_TIER_MODELS.claude[tier] },
  ];
}

/**
 * The default routing (`TIER_ROUTES` and `buildRoute` in @andy/domain, ADR-0050): Fable for
 * frontier, Opus for strong, Sonnet for fast, Haiku for cheap (`DEFAULT_TIER_MODELS`); no default
 * group uses cheap. Chat, planning and reviewing on strong, building by size (AI-777), weekly
 * reviews on frontier (AI-1046). Only
 * claude-sub is on; its levels match the quota policy (reserve 20%, warn 70%, pause 80%).
 * What `RoutingConfigStore.getGlobal` returns until Andy saves one.
 */
export const DEFAULT_ROUTING: RoutingConfig = RoutingConfig.parse({
  scope: "global",
  projectId: null,
  providers: {
    "claude-sub": { enabled: true, reservePct: 20, warnPct: 70, pausePct: 80 },
    // claude-api (AI-260): LATER_PROVIDERS, off until Andy enables it.
  },
  tiers: {
    frontier: claudeTier("frontier"),
    strong: claudeTier("strong"),
    fast: claudeTier("fast"),
    cheap: claudeTier("cheap"),
  },
  groups: DEFAULT_GROUP_TIERS,
  updatedAt: null,
});

/** The stored document's id: `global`, or `project-<id>`. */
export function routingKey(projectId: string | null): string {
  return projectId === null ? "global" : `project-${projectId}`;
}

/**
 * The stamp for a put: now, but always at least 1 ms after the one it replaces, so a writer
 * holding the old stamp is refused even when two puts land in the same millisecond.
 */
export function nextRoutingStamp(previous: string | null, now: Date): string {
  const floor = previous === null ? 0 : Date.parse(previous) + 1;
  return new Date(Math.max(now.getTime(), floor)).toISOString();
}

/**
 * A route dispatch passed over for a run, and why (AI-261: M10.14): its provider was off, at its
 * pause level, or the spend gate would refuse it. Kept on the run so the reason outlives logs.
 */
export const RouteSkip = z.strictObject({ route: Route, reason: z.string().max(300) });
export type RouteSkip = z.infer<typeof RouteSkip>;

/** Spread into `Run`. The default keeps older documents readable (no schema version bump). */
export const runRouteFields = {
  /**
   * AI-1420: the exact model version (e.g. `claude-opus-5-6`) behind the route's `model`: the
   * catalog's id when the task starts, then the one its harness reports it ran. Null before it
   * starts, and on older runs.
   */
  modelVersion: z.string().min(1).max(100).nullable().default(null),
  /** A pin plus a tier's routes: at most one more than a tier holds. */
  routeSkips: z
    .array(RouteSkip)
    .max(ROUTING_LIMITS.routesPerTier + 1)
    .default([]),
};
