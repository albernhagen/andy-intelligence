import {
  DEFAULT_TIER_MODELS,
  TierKey,
  type Effort,
  type ModelCatalog,
  type ModelPrice,
  type Route,
  type RunStep,
  stepTierOf,
} from "@andy/contracts";
import { aliasModel, catalogPrice, DEFAULT_MODEL_CATALOG } from "./model-catalog";
import type { EffectiveRouting } from "./route-resolver";
import { effortProblem, isClaudeModel } from "./routing-rules";
import type { SpendPrices } from "./spend-gate";
import type { PricedModel } from "./spend-estimate";

/**
 * Chat turns' routes (AI-423, ADR-0171). A chat step (`refine-chat`, `epic-chat`, …;
 * `brief-chat`, `plan-chat` and `milestone-chat` stay for old runs) never runs an agent: it is one model call with no
 * tools of its own (`direct` harness) on the Claude API with a key, behind the spend caps. With
 * that provider off, chat is off (chat on the subscription was removed, ADR-0273). The model follows the step's tier in routing settings: the tier's first
 * Claude route names it (`opus`, `sonnet`, `haiku`, `fable` or a priced `claude-…` id, AI-471), so
 * the defaults give Fable 5.2 for frontier, Opus 5.5 for strong (Andy 2026-12-01), Sonnet 5.5 for
 * fast and Haiku 5.5 for cheap (AI-508). A tier with no Claude route, or one naming an unpriced
 * model, uses CHAT_MODEL_BY_TIER.
 */

export const CHAT_STEPS = [
  "brief-chat",
  "plan-chat",
  "milestone-chat",
  "refine-chat",
  "epic-chat",
  "summary-chat",
  "chat",
] as const satisfies readonly RunStep[];
export type ChatStep = (typeof CHAT_STEPS)[number];

/**
 * Claude API model ids per tier, when the tier's routes name no priced Claude model: each tier's
 * default Claude alias (`DEFAULT_TIER_MODELS`, AI-508) as the code catalog's id.
 */
export const CHAT_MODEL_BY_TIER: Readonly<Record<TierKey, string>> = Object.fromEntries(
  TierKey.options.map((tier) => {
    const alias = DEFAULT_TIER_MODELS.claude[tier];
    const id = aliasModel(DEFAULT_MODEL_CATALOG, alias);
    if (!id) throw new Error(`no catalog model for default alias ${alias}`);
    return [tier, id];
  }),
) as Record<TierKey, string>;

/** A catalog price in the spend gate's shape. */
export function pricedModelOf(price: ModelPrice): PricedModel {
  return {
    priceInPerMTokUsd: price.inputUsdPerMTok,
    priceOutPerMTokUsd: price.outputUsdPerMTok,
    priceCacheReadPerMTokUsd: price.cacheReadUsdPerMTok,
    priceCacheWritePerMTokUsd: price.cacheWriteUsdPerMTok,
  };
}

/**
 * The chat models' list prices (USD per million tokens) in the code's catalog (AI-477: the stored
 * catalog, read at run time, can add or re-price models). Cache writes are the 5-minute rate, the
 * only one chat uses. A model not listed has no price, so the spend gate refuses it (fail closed).
 */
export const CLAUDE_API_PRICES: Readonly<Record<string, PricedModel>> = Object.fromEntries(
  Object.values(DEFAULT_MODEL_CATALOG.models).map((m) => [m.id, pricedModelOf(m.price)]),
);

/** Claude Code's model aliases as Claude API ids in the code's catalog (AI-471). */
export const CLAUDE_ALIAS_MODELS: Readonly<Record<string, string>> = {
  ...DEFAULT_MODEL_CATALOG.aliases,
  opusplan: DEFAULT_MODEL_CATALOG.aliases.opus ?? "claude-opus-5-5",
};

/**
 * The chat model for `tier`: its first Claude route's model as a priced Claude API id, else the
 * tier's default. Aliases resolve through `catalog` (AI-477), so they follow the weekly refresh;
 * a full id stays pinned. A trailing option such as `[1m]` is dropped (chat has a 1M window).
 */
export function chatModelFor(
  tier: TierKey,
  routing: EffectiveRouting,
  catalog: ModelCatalog = DEFAULT_MODEL_CATALOG,
): string {
  return chatModelAndEffort(tier, routing, catalog).model;
}

/**
 * `chatModelFor`, plus the route's effort (AI-675) only when chat runs that route's own model
 * and the resolved model takes the level. A fallback to the tier default, or an alias that
 * resolved to a model without that level, drops it: the model's own default applies.
 */
function chatModelAndEffort(
  tier: TierKey,
  routing: EffectiveRouting,
  catalog: ModelCatalog,
): { model: string; effort?: Effort } {
  const first = (routing.tiers[tier] ?? []).find((r) => isClaudeModel(r.model));
  if (first) {
    const raw = first.model.trim().toLowerCase();
    const open = raw.endsWith("]") ? raw.lastIndexOf("[") : -1;
    const id = open === -1 ? raw : raw.slice(0, open);
    const model = aliasModel(catalog, id) ?? id;
    if (catalogPrice(catalog, model)) {
      const effort = first.effort;
      return effort && !effortProblem("claude-code", model, effort) ? { model, effort } : { model };
    }
  }
  return { model: CHAT_MODEL_BY_TIER[tier] };
}

/**
 * A provisional price (copied from the model an alias moved from, AI-477) is reserved at this
 * multiple until Andy confirms it, so a pricier successor can't slip past the spend caps.
 */
export const PROVISIONAL_PRICE_RESERVE_FACTOR = 2;

/**
 * Prices for `claude-api` routes; every other provider is left to `fallback`. A provisional
 * catalog price is raised by PROVISIONAL_PRICE_RESERVE_FACTOR (fail safe, AI-477).
 */
export function withClaudeApiPrices(
  fallback: SpendPrices,
  catalog: () => Promise<ModelCatalog> = async () => DEFAULT_MODEL_CATALOG,
): SpendPrices {
  return async (route) => {
    if (route.provider !== "claude-api") return fallback(route);
    const current = await catalog();
    const price = catalogPrice(current, route.model);
    if (!price) return null;
    const id = aliasModel(current, route.model) ?? route.model;
    if (!current.models[id]?.provisional) return pricedModelOf(price);
    const k = PROVISIONAL_PRICE_RESERVE_FACTOR;
    return pricedModelOf({
      inputUsdPerMTok: price.inputUsdPerMTok * k,
      outputUsdPerMTok: price.outputUsdPerMTok * k,
      cacheReadUsdPerMTok: price.cacheReadUsdPerMTok * k,
      cacheWriteUsdPerMTok: price.cacheWriteUsdPerMTok * k,
    });
  };
}

export type ChatRouteResult =
  { kind: "route"; route: Route; tier: TierKey } | { kind: "off"; reason: string };

/** The chat step's routes under the effective routing, or why chat is off. */
export function chatRouteFor(
  step: ChatStep,
  routing: EffectiveRouting,
  catalog: ModelCatalog = DEFAULT_MODEL_CATALOG,
): ChatRouteResult {
  if (!routing.providers["claude-api"]?.enabled) {
    return {
      kind: "off",
      reason: "the Claude API provider is off in this project's model settings",
    };
  }
  const stepTier = stepTierOf(routing, step);
  // A chat turn has no ticket, so `by_size` (a ticket's tier) reads as the default tier.
  const tier: TierKey = !stepTier || stepTier === "by_size" ? "strong" : stepTier;
  const { model, effort } = chatModelAndEffort(tier, routing, catalog);
  return {
    kind: "route",
    tier,
    route: { harness: "direct", provider: "claude-api", model, ...(effort ? { effort } : {}) },
  };
}
