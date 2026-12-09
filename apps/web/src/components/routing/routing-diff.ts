import {
  ProviderKey,
  RunStep,
  Size,
  TierKey,
  type Route,
  type RoutingConfig,
  type StepTier,
  UiStep,
} from "@andy/contracts";
import { stepGroup } from "@andy/domain";
import {
  HARNESS_LABELS,
  PROVIDER_LABELS,
  STEP_LABELS,
  STEP_MODE_LABELS,
  TIER_LABELS,
  UI_STEP_LABELS,
  modelName,
} from "@/lib/settings-labels";

/** The parts of a routing config the Models editor changes. */
export type RoutingFields = Pick<
  RoutingConfig,
  "providers" | "tiers" | "steps" | "modes" | "sizeTiers"
>;

/** A part of the editor a change sits in, so its "Saved" cue shows there (AI-376). */
export type RoutingPart =
  | `tier:${TierKey}`
  | `step:${RunStep}`
  | `size:${Size}`
  | `mode:${UiStep}`
  | `provider:${ProviderKey}`;

/** A routing change log part in words (`sizeTiers` reads "tiers by size"; AI-634). */
export const routingPartName = (part: string) => (part === "sizeTiers" ? "tiers by size" : part);

/**
 * The sizes on Frontier and the background steps that run by size (AI-634): together, every
 * automatic run of those sizes uses Frontier. Empty sizes when either is empty.
 */
export function frontierSizes(
  sizeTiers: RoutingConfig["sizeTiers"],
  steps: RoutingConfig["steps"],
): { sizes: Size[]; steps: string[] } {
  const bySize = RunStep.options.filter(
    (s) => steps[s] === "by_size" && stepGroup(s) === "background",
  );
  const sizes = Size.options.filter((z) => sizeTiers[z] === "frontier");
  return bySize.length === 0 || sizes.length === 0
    ? { sizes: [], steps: [] }
    : { sizes, steps: bySize.map((s) => STEP_LABELS[s].name) };
}

export interface RoutingChange {
  part: RoutingPart;
  /** What changed, in words: "Fast: added route 2". */
  summary: string;
}

const sameRoute = (a: Route, b: Route) =>
  a.harness === b.harness && a.provider === b.provider && a.model === b.model;

const pct = (n: number) => (Number.isNaN(n) ? "?" : `${n}`);

const stepTierName = (t: StepTier) => (t === "by_size" ? "By size" : TIER_LABELS[t].name);

/** One tier's change in words: a route added or removed at the end, reordered, or edited. */
function tierSummary(name: string, before: Route[], after: Route[]): string {
  if (after.length === before.length + 1 && before.every((r, i) => sameRoute(r, after[i]!))) {
    return `${name}: added route ${after.length}`;
  }
  if (after.length < before.length) {
    const removed = before.length - after.length;
    return `${name}: removed ${removed === 1 ? "a route" : `${removed} routes`}`;
  }
  const sameSet =
    after.length === before.length &&
    after.every((r) => before.some((b) => sameRoute(b, r))) &&
    before.every((b) => after.some((r) => sameRoute(b, r)));
  if (sameSet) return `${name}: routes reordered`;
  const first = after.findIndex((r, i) => !before[i] || !sameRoute(r, before[i]!));
  const now = after[first]!;
  const was = before[first];
  // Name only the fields that changed, so a harness edit never reads as a model change.
  const fields = [
    (!was || was.harness !== now.harness) && `agent tool → ${HARNESS_LABELS[now.harness].name}`,
    (!was || was.provider !== now.provider) && `provider → ${PROVIDER_LABELS[now.provider].name}`,
    (!was || was.model !== now.model) && `model → ${modelName(now.model)}`,
  ].filter(Boolean);
  return `${name}: route ${first + 1} ${fields.join(", ")}`;
}

/** A provider's change in words: its switch, else which levels changed. */
function providerSummary(
  key: ProviderKey,
  before: RoutingFields["providers"][ProviderKey],
  after: RoutingFields["providers"][ProviderKey],
) {
  const name = PROVIDER_LABELS[key].name;
  if (before.enabled !== after.enabled) return `${name}: ${after.enabled ? "on" : "off"}`;
  const levels = [
    before.warnPct !== after.warnPct && `warn ${pct(after.warnPct)}%`,
    before.pausePct !== after.pausePct && `pause ${pct(after.pausePct)}%`,
    before.reservePct !== after.reservePct && `reserve ${pct(after.reservePct)}%`,
    before.dailyTaskLimit !== after.dailyTaskLimit &&
      `tasks a day ${after.dailyTaskLimit ?? "not set"}`,
    Boolean(before.chat) !== Boolean(after.chat) && `interactive chat ${after.chat ? "on" : "off"}`,
  ].filter(Boolean);
  return `${name}: ${levels.join(", ")}`;
}

/**
 * Every unsaved change between the last saved routing and the draft, in the order the page shows
 * them (modes, tiers, steps, sizes, providers). The save bar counts and names them.
 */
export function routingChanges(saved: RoutingFields, draft: RoutingFields): RoutingChange[] {
  const changes: RoutingChange[] = [];
  for (const step of UiStep.options) {
    if (saved.modes[step] === draft.modes[step]) continue;
    changes.push({
      part: `mode:${step}`,
      summary: `${UI_STEP_LABELS[step].name}: ${STEP_MODE_LABELS[saved.modes[step]].name} → ${STEP_MODE_LABELS[draft.modes[step]].name}`,
    });
  }
  for (const tier of TierKey.options) {
    const before = saved.tiers[tier];
    const after = draft.tiers[tier];
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    changes.push({
      part: `tier:${tier}`,
      summary: tierSummary(TIER_LABELS[tier].name, before, after),
    });
  }
  for (const step of RunStep.options) {
    if (saved.steps[step] === draft.steps[step]) continue;
    changes.push({
      part: `step:${step}`,
      summary: `${STEP_LABELS[step].name}: ${stepTierName(saved.steps[step])} → ${stepTierName(draft.steps[step])}`,
    });
  }
  for (const size of Size.options) {
    if (saved.sizeTiers[size] === draft.sizeTiers[size]) continue;
    changes.push({
      part: `size:${size}`,
      summary: `${size} tickets: ${TIER_LABELS[saved.sizeTiers[size]].name} → ${TIER_LABELS[draft.sizeTiers[size]].name}`,
    });
  }
  for (const key of ProviderKey.options) {
    // An unset chat switch is off (AI-461): switching it on and off again is no change.
    const flat = (p: RoutingFields["providers"][ProviderKey]) =>
      JSON.stringify({ ...p, chat: Boolean(p.chat) });
    if (flat(saved.providers[key]) === flat(draft.providers[key])) continue;
    changes.push({
      part: `provider:${key}`,
      summary: providerSummary(key, saved.providers[key], draft.providers[key]),
    });
  }
  return changes;
}
