import type { Route, RunStep, TierKey } from "@andy/contracts";
import type { EffectiveRouting } from "./route-resolver";
import type { SpendPrices } from "./spend-gate";
import type { PricedModel } from "./spend-estimate";

/**
 * Chat turns' routes (AI-423, ADR-0171; AI-461, ADR-0185). A chat step (`brief-chat`, `plan-chat`,
 * `ideate-chat`, `milestone-chat`, `refine-chat`) never runs an agent: it is one model call with no
 * tools of its own (`direct` harness). Two providers can serve it, tried in this order:
 *
 * 1. `claude-sub`, when that provider is on and its `chat` switch is set: the Claude Code CLI on
 *    the control plane, signed in with Andy's subscription. No spend.
 * 2. `claude-api`, when that provider is on: the Claude API with a key, behind the spend caps.
 *
 * Neither: chat is off. The model follows the step's tier in routing settings: frontier and strong
 * use Opus 5.5 (the default, Andy 2026-12-01), fast and cheap Sonnet 5.5.
 */

export const CHAT_STEPS = [
  "brief-chat",
  "plan-chat",
  "ideate-chat",
  "milestone-chat",
  "refine-chat",
] as const satisfies readonly RunStep[];
export type ChatStep = (typeof CHAT_STEPS)[number];

/** Claude API model ids per tier. */
export const CHAT_MODEL_BY_TIER: Record<TierKey, string> = {
  frontier: "claude-opus-5-5",
  strong: "claude-opus-5-5",
  fast: "claude-sonnet-5-5",
  cheap: "claude-sonnet-5-5",
};

/**
 * Anthropic's list prices (USD per million tokens) for the chat models, as of 2026-12-01.
 * Cache writes are the 5-minute rate (1.25 × input), the only one chat uses. A model not listed
 * has no price, so the spend gate refuses it (fail closed).
 */
export const CLAUDE_API_PRICES: Readonly<Record<string, PricedModel>> = {
  "claude-opus-5-5": {
    priceInPerMTokUsd: 4,
    priceOutPerMTokUsd: 20,
    priceCacheReadPerMTokUsd: 0.2,
    priceCacheWritePerMTokUsd: 5,
  },
  "claude-sonnet-5-5": {
    priceInPerMTokUsd: 2,
    priceOutPerMTokUsd: 10,
    priceCacheReadPerMTokUsd: 0.1,
    priceCacheWritePerMTokUsd: 2.5,
  },
};

/** Prices for `claude-api` routes; every other provider is left to `fallback`. */
export function withClaudeApiPrices(fallback: SpendPrices): SpendPrices {
  return async (route) =>
    route.provider === "claude-api" ? (CLAUDE_API_PRICES[route.model] ?? null) : fallback(route);
}

export type ChatRouteResult =
  /** `routes`: one or two, first choice first; at most one per provider. */
  { kind: "route"; routes: Route[]; tier: TierKey } | { kind: "off"; reason: string };

/** Whether `route` is the subscription chat route (no spend, no web pages). */
export const isSubscriptionChat = (route: Route) => route.provider === "claude-sub";

/** The chat step's routes under the effective routing, or why chat is off. */
export function chatRouteFor(step: ChatStep, routing: EffectiveRouting): ChatRouteResult {
  const sub = routing.providers["claude-sub"];
  const providers: Route["provider"][] = [];
  if (sub?.enabled && sub.chat) providers.push("claude-sub");
  if (routing.providers["claude-api"]?.enabled) providers.push("claude-api");
  if (providers.length === 0) {
    return {
      kind: "off",
      reason: "the Claude API provider is off in this project's routing settings",
    };
  }
  const stepTier = routing.steps[step];
  // A chat turn has no ticket, so `by_size` (a ticket's tier) reads as the default tier.
  const tier: TierKey = !stepTier || stepTier === "by_size" ? "strong" : stepTier;
  const model = CHAT_MODEL_BY_TIER[tier];
  return {
    kind: "route",
    tier,
    routes: providers.map((provider) => ({ harness: "direct", provider, model })),
  };
}
