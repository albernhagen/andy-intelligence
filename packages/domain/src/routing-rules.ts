import type { Effort, HarnessKey, ProviderKey, Route } from "@andy/contracts";

/**
 * Route compatibility (AI-231: M9.4; routing-and-policy.md "Compatibility enforced on save"):
 * which provider each harness runs on, and which models it takes. Pure; M9.6 (resolver) and
 * M9.7 (settings API and MCP) call `routeProblem` at resolve time and on save.
 */

/**
 * The providers each harness may run on: Claude Code on the subscription or, pay-per-use, an API
 * key (`claude-api`, AI-260).
 */
export const HARNESS_PROVIDERS: Readonly<Record<HarnessKey, readonly ProviderKey[]>> = {
  "claude-code": ["claude-sub", "claude-api"],
  jules: ["google-sub"],
  opencode: ["openrouter"],
  direct: ["openrouter"],
};

export const ROUTE_MODEL_MAX = 100;

/** Claude Code's model aliases; a trailing `[…]` option such as `[1m]` is allowed. */
const CLAUDE_ALIASES = new Set(["opus", "sonnet", "haiku", "fable", "opusplan"]);

/** A Claude model: a full id (`claude-…`) or one of Claude Code's aliases (`opus`, `sonnet`). */
export function isClaudeModel(model: string): boolean {
  const id = model.trim().toLowerCase();
  if (id.startsWith("claude-")) return true;
  // String ops, not a regex: the id is untrusted input (no backtracking on `[[[…`).
  const open = id.endsWith("]") ? id.lastIndexOf("[") : -1;
  return CLAUDE_ALIASES.has(open === -1 ? id : id.slice(0, open));
}

/** Why `route` can't run, or null when it can. The reason names what is wrong. */
export function routeProblem(route: Route): string | null {
  const { harness, provider, model } = route;
  const expected = HARNESS_PROVIDERS[harness];
  if (!expected.includes(provider)) {
    return `agent tool ${harness} doesn't run on provider ${provider} (it needs ${expected.join(" or ")})`;
  }
  const id = model.trim();
  if (id === "") return "the model id is empty";
  if (id.length > ROUTE_MODEL_MAX) {
    return `the model id is ${id.length} characters (at most ${ROUTE_MODEL_MAX})`;
  }
  if (harness === "claude-code" && !isClaudeModel(id)) {
    return `agent tool claude-code takes only Claude models, not ${id}`;
  }
  if (route.effort) return effortProblem(harness, id, route.effort);
  return null;
}

/**
 * Claude model ids that take no effort level, or not every level (AI-675). Claude Code's
 * aliases always name a current model, which takes all five.
 */
const NO_EFFORT = [
  "claude-3",
  "claude-haiku-4",
  "claude-sonnet-4-5",
  "claude-sonnet-4-0",
  "claude-opus-4-0",
  "claude-opus-4-1",
  "claude-sonnet-4-2",
  "claude-opus-4-2",
];
const NO_XHIGH_MAX = ["claude-opus-4-5"];
const NO_XHIGH = ["claude-opus-4-6", "claude-sonnet-4-6"];

/** Why `effort` can't run on this harness and model, or null (AI-675). */
export function effortProblem(harness: HarnessKey, model: string, effort: Effort): string | null {
  if (harness !== "claude-code") {
    return `effort applies only to Claude models on agent tool claude-code, not ${harness}`;
  }
  const id = model.toLowerCase();
  const starts = (prefixes: readonly string[]) => prefixes.some((p) => id.startsWith(p));
  if (starts(NO_EFFORT)) return `model ${model} takes no effort level`;
  if (starts(NO_XHIGH_MAX) && (effort === "xhigh" || effort === "max")) {
    return `model ${model} takes effort low, medium or high only`;
  }
  if (starts(NO_XHIGH) && effort === "xhigh") {
    return `model ${model} takes effort low, medium, high or max, not xhigh`;
  }
  return null;
}
