import {
  DEFAULT_TIER_MODELS,
  TierKey,
  type Effort,
  type ModelCatalog,
  type ModelPrice,
  type Route,
  type RunStep,
  type StepMode,
  type UiStep,
} from "@andy/contracts";
import { aliasModel, catalogPrice, DEFAULT_MODEL_CATALOG } from "./model-catalog";
import type { EffectiveRouting } from "./route-resolver";
import { effortProblem, isClaudeModel } from "./routing-rules";
import type { SpendPrices } from "./spend-gate";
import type { PricedModel } from "./spend-estimate";

/**
 * Chat turns' routes (AI-423, ADR-0171; AI-461, ADR-0185). A chat step (`brief-chat`, `plan-chat`,
 * `ideate-chat`, `milestone-chat`, `refine-chat`) never runs an agent: it is one model call with no
 * tools of its own (`direct` harness). Three providers can serve it (AI-650, ADR-0234), in the
 * order the step tier lists their routes (`chatRouteFor`):
 *
 * - `claude-sub`, when that provider is on and its `chat` switch is set: the Claude Code CLI on
 *   the control plane, signed in with Andy's subscription. No spend.
 * - `claude-api`, when that provider is on: the Claude API with a key, behind the spend caps.
 * - `openrouter`, when that provider is on and the catalog prices the route's model: OpenRouter's
 *   chat completions with a key, behind the spend caps. No web pages.
 *
 * None: chat is off. A Claude route's model follows the step's tier in routing settings: the tier's first
 * Claude route names it (`opus`, `sonnet`, `haiku`, `fable` or a priced `claude-…` id, AI-471), so
 * the defaults give Fable 5.2 for frontier, Opus 5.5 for strong (Andy 2026-12-01), Sonnet 5.5 for
 * fast and Haiku 5.5 for cheap (AI-508). A tier with no Claude route, or one naming an unpriced
 * model, uses CHAT_MODEL_BY_TIER.
 */

export const CHAT_STEPS = [
  "brief-chat",
  "plan-chat",
  "ideate-chat",
  "milestone-chat",
  "refine-chat",
  "epic-chat",
  "summary-chat",
  "chat",
] as const satisfies readonly RunStep[];
export type ChatStep = (typeof CHAT_STEPS)[number];

/**
 * The chat step that runs each UI step inline (AI-531, ADR-0207). Set to `agent`, the step's chat
 * reads as off with AGENT_MODE_REASON, so every caller's existing fallback (the step's agent task)
 * runs instead. A chat step not named here (the milestone interview) has no agent form.
 */
export const UI_STEP_CHAT: Readonly<Record<UiStep, ChatStep>> = {
  brief: "brief-chat",
  plan: "plan-chat",
  ideate: "ideate-chat",
  refine: "refine-chat",
  epic: "epic-chat",
  chat: "chat",
};

/** The UI step a chat step runs inline, or null when it has no agent form. */
export function uiStepOf(step: ChatStep): UiStep | null {
  const hit = Object.entries(UI_STEP_CHAT).find(([, chat]) => chat === step);
  return hit ? (hit[0] as UiStep) : null;
}

/** The step's mode under `routing`; inline when unset. */
export function stepModeOf(step: UiStep, routing: Pick<EffectiveRouting, "modes">): StepMode {
  return routing.modes?.[step] ?? "inline";
}

/** Why chat is off for a UI step set to agent: shown where the chat would be. */
export const AGENT_MODE_REASON =
  "this project runs this step as an agent task (Project settings → Models → Inline or agent)";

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
  const first = routing.tiers[tier].find((r) => isClaudeModel(r.model));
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

/** Whether the catalog prices `route` for the spend gate: a chat route on a paid provider. */
const catalogPriced = (route: Route) =>
  route.provider === "claude-api" ||
  (route.provider === "openrouter" && route.harness === "direct");

/**
 * Catalog prices for `claude-api` routes and `direct` `openrouter` routes (chat, AI-650); every
 * other route is left to `fallback`. A provisional catalog price is raised by
 * PROVISIONAL_PRICE_RESERVE_FACTOR (fail safe, AI-477). A model the catalog lacks has no price.
 */
export function withClaudeApiPrices(
  fallback: SpendPrices,
  catalog: () => Promise<ModelCatalog> = async () => DEFAULT_MODEL_CATALOG,
): SpendPrices {
  return async (route) => {
    if (!catalogPriced(route)) return fallback(route);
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
  /** `routes`: one or two, first choice first; at most one per provider. */
  { kind: "route"; routes: Route[]; tier: TierKey } | { kind: "off"; reason: string };

/** Whether `route` is the subscription chat route (no spend, no web pages). */
export const isSubscriptionChat = (route: Route) => route.provider === "claude-sub";

/** Providers with a chat adapter (AI-650). `google-sub` has none. */
export const CHAT_PROVIDERS: ReadonlySet<Route["provider"]> = new Set([
  "claude-sub",
  "claude-api",
  "openrouter",
]);

/** Most routes a chat turn tries: the first usable one, then one fallback (ADR-0185). */
export const CHAT_MAX_ROUTES = 2;

const CLAUDE_API_OFF = "the Claude API provider is off in this project's model settings";

/**
 * The chat step's routes under the effective routing, or why chat is off (AI-650, ADR-0234). It
 * walks the step tier's routes in order and keeps those whose provider has a chat adapter
 * (`adapters`) and is on; the first usable one runs the turn, the next is its fallback:
 *
 * - An `openrouter` route runs as itself when the model catalog prices its model; unpriced, it
 *   is skipped (fail closed).
 * - A Claude model route stands for the Claude chat providers: `claude-sub` (on, with its `chat`
 *   switch), then `claude-api` (on), on the model `chatModelAndEffort` picks.
 * - Any other route is skipped. When the tier has no Claude route, the Claude providers still
 *   come after its routes, on the tier's default Claude model, as before AI-650.
 *
 * At most one route per provider and CHAT_MAX_ROUTES in all. None: chat is off, and the reason
 * says why each skipped route can't run.
 */
export function chatRouteFor(
  step: ChatStep,
  routing: EffectiveRouting,
  catalog: ModelCatalog = DEFAULT_MODEL_CATALOG,
  adapters: ReadonlySet<Route["provider"]> = CHAT_PROVIDERS,
): ChatRouteResult {
  const ui = uiStepOf(step);
  if (ui && stepModeOf(ui, routing) === "agent") return { kind: "off", reason: AGENT_MODE_REASON };
  const stepTier = routing.steps[step];
  // A chat turn has no ticket, so `by_size` (a ticket's tier) reads as the default tier.
  const tier: TierKey = stepTier === "by_size" ? "strong" : stepTier;

  const isOn = (provider: Route["provider"]) => routing.providers[provider].enabled;
  const claudeProviders: Route["provider"][] = [];
  if (adapters.has("claude-sub") && isOn("claude-sub") && routing.providers["claude-sub"].chat) {
    claudeProviders.push("claude-sub");
  }
  if (adapters.has("claude-api") && isOn("claude-api")) claudeProviders.push("claude-api");

  const routes: Route[] = [];
  const skipped: string[] = [];
  const add = (route: Route) => {
    if (!routes.some((r) => r.provider === route.provider)) routes.push(route);
  };
  const addClaude = () => {
    const { model, effort } = chatModelAndEffort(tier, routing, catalog);
    for (const provider of claudeProviders) {
      add({ harness: "direct", provider, model, ...(effort ? { effort } : {}) });
    }
  };
  let claudeAdded = false;
  for (const route of routing.tiers[tier]) {
    if (isClaudeModel(route.model)) {
      if (!claudeAdded) addClaude();
      claudeAdded = true;
      continue;
    }
    const name = `${route.provider}/${route.model}`;
    if (!adapters.has(route.provider)) {
      skipped.push(`${name}: ${route.provider} has no chat adapter`);
    } else if (!isOn(route.provider)) {
      skipped.push(`${name}: the ${route.provider} provider is off`);
    } else if (!catalogPrice(catalog, route.model)) {
      skipped.push(`${name}: the model catalog has no price for it`);
    } else {
      add({ harness: "direct", provider: route.provider, model: route.model });
    }
  }
  if (!claudeAdded) addClaude();

  if (routes.length === 0) {
    const reason =
      skipped.length > 0 ? `${skipped.join("; ")}; and ${CLAUDE_API_OFF}` : CLAUDE_API_OFF;
    return { kind: "off", reason };
  }
  return { kind: "route", tier, routes: routes.slice(0, CHAT_MAX_ROUTES) };
}
