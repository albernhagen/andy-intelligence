import { z } from "zod";
import { ProviderKey, Route, RoutedStep, Size, TierKey, Timestamp } from "./common";

/**
 * Model routing config (AI-230: M9.3; since ADR-0273 Claude only). One stored document for
 * global, and at most one per project: which providers are on and their quota levels, each
 * tier's ordered routes, and which tier each run step uses. Storage and shape only: route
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

/** Stored configs may name the removed Google subscription and OpenRouter (ADR-0273). */
const Providers = z.preprocess(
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
 * Steps added after routing configs were first stored (AI-134: project agent tasks; AI-323: the
 * digest summary; AI-383: plan-epic; AI-412: draft-brief). A stored config without them reads with these tiers, so older documents still
 * parse (additive change).
 */
export const LATER_STEP_TIERS = {
  "plan-project": "strong",
  ideate: "strong",
  summarize: "fast",
  "plan-epic": "strong",
  "draft-brief": "strong",
  // AI-423: Opus 5.5 by default (Andy, 2026-12-01); "fast" moves it to Sonnet 5.5.
  "brief-chat": "strong",
  // AI-432: the plan step's chat, as the brief's.
  "plan-chat": "strong",
  // AI-433: the ideate form's chat.
  "ideate-chat": "strong",
  // AI-434: a milestone's interview.
  "milestone-chat": "strong",
  // AI-443: a fix run edits code like a build, sized by its ticket.
  fix: "by_size",
  // AI-436: a ticket's refine chat.
  "refine-chat": "strong",
  // AI-483: the milestone-end review weighs the whole milestone.
  "milestone-review": "strong",
  // AI-527: an epic breakdown drafted directly, as plan-epic's tier.
  "epic-chat": "strong",
  // AI-588: the weekly system reviews read the whole repo against its docs.
  "architecture-review": "strong",
  "design-review": "strong",
  "product-review": "strong",
  // AI-593: the weekly "state of the system" summary weighs every review type at once.
  "summary-chat": "strong",
  // AI-644: Chat with Andy Intelligence, as the other chats Andy waits on.
  chat: "strong",
} as const;

/** Stored configs may still list the removed `scout` step (the model check, ADR-0273). */
const StepTiers = z.preprocess(
  (v) => (isMap(v) ? { ...LATER_STEP_TIERS, ...knownKeys(v, RoutedStep.options) } : v),
  z.record(RoutedStep, StepTier),
);

/**
 * Steps Andy drives from the web UI that can run either way (AI-531, ADR-0207): `inline` is one
 * direct Claude call through the chat gateway, answered in seconds; `agent` is the step's agent
 * task on Actions or the local runner. True async dev work (build, fix, review, verify, sync,
 * auto-refine) has no choice: it is always an agent task. A milestone's interview has no agent
 * form, so it isn't here. `chat` (AI-644, ADR-0234) is Chat with Andy Intelligence; its agent form
 * (a read-only task on the repo) lands with AI-649, until then agent reads as chat off.
 */
export const UiStep = z.enum(["brief", "plan", "ideate", "refine", "epic", "chat"]);
export type UiStep = z.infer<typeof UiStep>;

export const StepMode = z.enum(["inline", "agent"]);
export type StepMode = z.infer<typeof StepMode>;

/** Every UI step runs inline unless a config says otherwise (Andy, 2026-12-05). */
export const DEFAULT_STEP_MODES: Readonly<Record<UiStep, StepMode>> = Object.fromEntries(
  UiStep.options.map((s) => [s, "inline"]),
) as Record<UiStep, StepMode>;

/** Unset (configs stored before AI-531) or a missing step reads as its default: inline. */
const StepModes = z.preprocess(
  (v) =>
    v === undefined
      ? { ...DEFAULT_STEP_MODES }
      : v && typeof v === "object" && !Array.isArray(v)
        ? { ...DEFAULT_STEP_MODES, ...v }
        : v,
  z.record(UiStep, StepMode),
);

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
  providers: Providers,
  tiers: Tiers,
  steps: StepTiers,
  /** Each UI step's mode (AI-531): inline or agent. */
  modes: StepModes,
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
export const RoutingConfigInput = z
  .object({ ...scopeFields, ...routingFields })
  .refine(scopeMatches, { message: "projectId must be set for project scope and null for global" });
export type RoutingConfigInput = z.infer<typeof RoutingConfigInput>;

/** A stored config. `updatedAt` null: never stored (the global default). */
export const RoutingConfig = z
  .object({ ...scopeFields, ...routingFields, updatedAt: Timestamp.nullable() })
  .refine(scopeMatches, { message: "projectId must be set for project scope and null for global" });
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
 * step uses frontier or cheap, only a ticket or epic pin or a step moved there. Refine on fast,
 * plan, build and sync by size. Only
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
  steps: {
    refine: "fast",
    plan: "by_size",
    build: "by_size",
    review: "fast",
    verify: "fast",
    sync: "by_size",
    // plan-project, ideate (strong, as they ran before routing) and summarize (fast):
    // LATER_STEP_TIERS.
  },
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
  /** A pin plus a tier's routes: at most one more than a tier holds. */
  routeSkips: z
    .array(RouteSkip)
    .max(ROUTING_LIMITS.routesPerTier + 1)
    .default([]),
};
