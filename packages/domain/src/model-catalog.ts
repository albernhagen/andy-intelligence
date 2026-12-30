import {
  CatalogAlias,
  ModelCatalog,
  MODEL_CATALOG_MAX_MODELS,
  type CatalogModel,
  type ModelPrice,
} from "@andy/contracts";

/**
 * The model catalog's rules (AI-477), pure. The catalog says which model each alias names now and
 * what each priced model costs; chat, the spend gate and run costs read it. The weekly model
 * refresh (`refreshCatalog`) moves an alias to its family's newest listed version on its own
 * (Andy 2026-12-02). Providers list no prices, so a new version carries the price of the one it
 * replaced (`priceFrom` names it), with nothing for Andy to confirm (Andy 2026-12-28, AI-1330,
 * ADR-0642). A release that ships the real price in DEFAULT_MODEL_CATALOG replaces a copied one;
 * Andy can still correct a price (`setPrice`).
 *
 * Only aliases move. A route that names a full id (`claude-fable-5-2`) stays pinned to it.
 */

const SEEDED_AT = "2026-12-02T00:00:00.000Z";
const price = (input: number, output: number, cacheRead: number): ModelPrice => ({
  inputUsdPerMTok: input,
  outputUsdPerMTok: output,
  cacheReadUsdPerMTok: cacheRead,
  cacheWriteUsdPerMTok: input * 1.25,
});
const confirmed = (id: string, p: ModelPrice): CatalogModel => ({
  id,
  provider: "anthropic",
  price: p,
  priceFrom: null,
  eval: null,
  addedAt: SEEDED_AT,
});

/** Anthropic's list prices (2026-12-28): what the catalog holds before any refresh. */
export const DEFAULT_MODEL_CATALOG: ModelCatalog = ModelCatalog.parse({
  aliases: {
    opus: "claude-opus-5-6",
    sonnet: "claude-sonnet-5-6",
    haiku: "claude-haiku-5-5",
    fable: "claude-fable-5-2",
  },
  models: Object.fromEntries(
    [
      confirmed("claude-opus-5-5", price(4, 20, 0.2)),
      confirmed("claude-opus-5-6", price(4, 20, 0.2)),
      confirmed("claude-sonnet-5-5", price(2, 10, 0.1)),
      confirmed("claude-sonnet-5-6", price(2, 10, 0.1)),
      confirmed("claude-haiku-5-5", price(0.1, 0.5, 0.01)),
      confirmed("claude-fable-5-2", price(8, 40, 0.2)),
      confirmed("claude-fable-5-1", price(10, 50, 0.25)),
    ].map((m) => [m.id, m]),
  ),
  checkedAt: null,
});

/** Claude Code aliases that follow another alias (`opusplan` runs Opus). */
const ALIAS_FOLLOWS: Readonly<Record<string, CatalogAlias>> = { opusplan: "opus" };

type Version = [number, number];

/** A Claude model id's family and version: `claude-fable-5-2` → fable, [5, 2]. Else null. */
export function claudeVersion(id: string): { family: CatalogAlias; version: Version } | null {
  const m = /^claude-(opus|sonnet|haiku|fable)-(\d{1,3})(?:-(\d{1,2}))?$/.exec(id);
  if (!m) return null;
  return { family: m[1] as CatalogAlias, version: [Number(m[2]), Number(m[3] ?? 0)] };
}

const newer = (a: Version, b: Version) => a[0] > b[0] || (a[0] === b[0] && a[1] > b[1]);

/** The model an alias (or `opusplan`) names in `catalog`; null for anything else. */
export function aliasModel(catalog: ModelCatalog, name: string): string | null {
  const alias = Object.hasOwn(ALIAS_FOLLOWS, name) ? ALIAS_FOLLOWS[name] : name;
  const parsed = CatalogAlias.safeParse(alias);
  return parsed.success ? (catalog.aliases[parsed.data] ?? null) : null;
}

/** A Claude route's model without case, spaces or a trailing option: `Opus[1m]` is `opus`. */
export function claudeModelName(model: string): string {
  const id = model.trim().toLowerCase();
  // String ops, not a regex: the id is untrusted input (no backtracking on `[[[…`).
  const open = id.endsWith("]") ? id.lastIndexOf("[") : -1;
  return open === -1 ? id : id.slice(0, open);
}

/**
 * The full model id to run for a route's `model` (AI-1420, ADR-0692): the catalog's version for a
 * family name, any other name unchanged. A harness must never get the bare family name: its pinned
 * release resolves that to the newest version it knew when it shipped, not to the catalog's.
 */
export const modelIdFor = (catalog: ModelCatalog, name: string): string =>
  aliasModel(catalog, claudeModelName(name)) ?? name;

/** The price of a model id or alias; null when the catalog can't price it. */
export function catalogPrice(catalog: ModelCatalog, model: string): ModelPrice | null {
  const id = aliasModel(catalog, model) ?? model;
  return Object.hasOwn(catalog.models, id) ? (catalog.models[id]?.price ?? null) : null;
}

/**
 * A stored catalog over the code's: models the code knows and the store lacks are added, a stored
 * price copied by the refresh (`priceFrom` set) gives way to the code's list price for that model,
 * and an alias takes the newer of the two versions, so a code release can move it too.
 */
export function mergeCatalog(
  stored: ModelCatalog | null,
  base: ModelCatalog = DEFAULT_MODEL_CATALOG,
): ModelCatalog {
  if (!stored) return base;
  const aliases = { ...base.aliases };
  for (const alias of CatalogAlias.options) {
    const mine = stored.aliases[alias];
    if (!mine) continue;
    const theirs = base.aliases[alias];
    const a = claudeVersion(mine)?.version;
    const b = theirs ? claudeVersion(theirs)?.version : undefined;
    aliases[alias] = theirs && b && (!a || newer(b, a)) ? theirs : mine;
  }
  return { aliases, models: mergeModels(stored.models, base.models), checkedAt: stored.checkedAt };
}

/** Stored models over the code's; a copied stored price gives way to the code's list price. */
function mergeModels(
  stored: ModelCatalog["models"],
  base: ModelCatalog["models"],
): ModelCatalog["models"] {
  const models = { ...base, ...stored };
  for (const [id, mine] of Object.entries(stored)) {
    const known = Object.hasOwn(base, id) ? base[id] : undefined;
    if (known && mine.priceFrom)
      models[id] = { ...mine, price: { ...known.price }, priceFrom: null };
  }
  return models;
}

/** One alias the refresh moved. */
export interface AliasMove {
  alias: CatalogAlias;
  from: string;
  to: string;
  /** The new model's price was copied from `from` (no list price known for it). */
  priceCopied: boolean;
}

/**
 * The catalog after reading a provider's listed model ids at `at`: each alias moves to the newest
 * listed version of its family when that is newer than the one it names. A model with no known
 * price copies the replaced model's (`priceFrom`), settled: nothing waits for Andy. Never moves an alias back, never drops the
 * model an alias names. `checkedAt` is stamped either way.
 */
export function refreshCatalog(
  catalog: ModelCatalog,
  listedIds: readonly string[],
  at: Date,
): { catalog: ModelCatalog; moves: AliasMove[] } {
  const aliases = { ...catalog.aliases };
  const models = { ...catalog.models };
  const moves: AliasMove[] = [];
  for (const alias of CatalogAlias.options) {
    const current = aliases[alias];
    const currentVersion = current ? claudeVersion(current)?.version : undefined;
    if (!current || !currentVersion) continue;
    let best: { id: string; version: Version } | null = null;
    for (const id of listedIds) {
      const v = claudeVersion(id);
      if (!v || v.family !== alias || !newer(v.version, best?.version ?? currentVersion)) continue;
      best = { id, version: v.version };
    }
    if (!best) continue;
    const from = models[current];
    let target = models[best.id];
    if (!target) {
      if (!from) continue; // nothing to price it from: the alias stays where it is
      target = {
        id: best.id,
        provider: "anthropic",
        price: { ...from.price },
        priceFrom: current,
        eval: null,
        addedAt: at.toISOString(),
      };
      models[best.id] = target;
    }
    aliases[alias] = best.id;
    moves.push({ alias, from: current, to: best.id, priceCopied: target.priceFrom === current });
  }
  return {
    catalog: { aliases, models: capModels(models, aliases), checkedAt: at.toISOString() },
    moves,
  };
}

/** At most MODEL_CATALOG_MAX_MODELS models: the oldest not named by an alias drop first. */
function capModels(
  models: ModelCatalog["models"],
  aliases: ModelCatalog["aliases"],
): ModelCatalog["models"] {
  const all = Object.values(models);
  if (all.length <= MODEL_CATALOG_MAX_MODELS) return models;
  const named = new Set(Object.values(aliases));
  const drop = new Set(
    all
      .filter((m) => !named.has(m.id))
      .sort((a, b) => a.addedAt.localeCompare(b.addedAt))
      .slice(0, all.length - MODEL_CATALOG_MAX_MODELS)
      .map((m) => m.id),
  );
  return Object.fromEntries(all.filter((m) => !drop.has(m.id)).map((m) => [m.id, m]));
}

/**
 * The price the spend gate reserves for a model id or alias. A list price is used as is. A price
 * the refresh copied (`priceFrom` set) is raised, field by field, to the highest price of any
 * model in the catalog of the same family (ADR-0642), so a pricier successor can't slip past the
 * spend caps while nobody confirms it. Null when the catalog can't price it.
 */
export function reservePrice(catalog: ModelCatalog, model: string): ModelPrice | null {
  const id = aliasModel(catalog, model) ?? model;
  const own = Object.hasOwn(catalog.models, id) ? catalog.models[id] : undefined;
  if (!own) return null;
  const family = claudeVersion(id)?.family;
  if (!own.priceFrom || !family) return own.price;
  const max = { ...own.price };
  for (const m of Object.values(catalog.models)) {
    if (claudeVersion(m.id)?.family !== family) continue;
    for (const k of Object.keys(max) as (keyof ModelPrice)[]) max[k] = Math.max(max[k], m.price[k]);
  }
  return max;
}

/** The catalog with `id`'s price set by Andy (a correction): no longer copied. Null if unknown. */
export function setPrice(catalog: ModelCatalog, id: string, p: ModelPrice): ModelCatalog | null {
  const model = Object.hasOwn(catalog.models, id) ? catalog.models[id] : undefined;
  if (!model) return null;
  return {
    ...catalog,
    models: {
      ...catalog.models,
      [id]: { ...model, price: { ...p }, priceFrom: null },
    },
  };
}

/** The aliases a model id is named by, for labels: `claude-fable-5-2` → ["fable"]. */
export function aliasesOf(catalog: ModelCatalog, id: string): CatalogAlias[] {
  return CatalogAlias.options.filter((a) => catalog.aliases[a] === id);
}

/** A price in short form: `$8 / $40 per MTok`. */
export function formatModelPrice(p: ModelPrice): string {
  const usd = (n: number) => `$${Number(n.toFixed(4))}`;
  return `${usd(p.inputUsdPerMTok)} / ${usd(p.outputUsdPerMTok)} per MTok`;
}
