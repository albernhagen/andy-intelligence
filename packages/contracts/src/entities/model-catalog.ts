import { z } from "zod";
import { Id, Timestamp } from "./common";

/**
 * The model catalog (AI-477): which model each alias (`opus`, `sonnet`, `haiku`, `fable`) names
 * now, and the API list price of each model the control plane can price. The weekly model refresh
 * moves an alias to its family's newest version (Andy 2026-12-02: automatically); a model added
 * that way carries the price it replaced, marked `provisional`, until Andy confirms or edits it.
 * Providers' model lists carry no prices, so nothing sets a price silently.
 */

/** A non-negative USD price per million tokens. */
const usdPerMTok = z.number().nonnegative().max(10_000);

export const ModelPrice = z.object({
  inputUsdPerMTok: usdPerMTok,
  outputUsdPerMTok: usdPerMTok,
  cacheReadUsdPerMTok: usdPerMTok,
  /** The 5-minute cache write price. */
  cacheWriteUsdPerMTok: usdPerMTok,
});
export type ModelPrice = z.infer<typeof ModelPrice>;

/** A model id as a provider lists it, e.g. `claude-fable-5-2`. */
export const CatalogModelId = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9][a-z0-9.-]*$/);

/**
 * AI-703: the task eval run the refresh started when it moved an alias to this model (ADR-0245):
 * its id, or why none started. Shown beside the price to confirm.
 */
export const CatalogModelEval = z.object({
  runId: Id.nullable(),
  note: z.string().max(300).nullable(),
});
export type CatalogModelEval = z.infer<typeof CatalogModelEval>;

export const CatalogModel = z.object({
  id: CatalogModelId,
  /** The provider whose list names it. Only `anthropic` today. */
  provider: z.enum(["anthropic"]),
  price: ModelPrice,
  /** Copied from the model it replaced; Andy hasn't confirmed it yet (a Needs-you item). */
  provisional: z.boolean(),
  /** For a provisional price, the model it was copied from. */
  priceFrom: CatalogModelId.nullable(),
  addedAt: Timestamp,
  /** AI-703: the eval run an alias move to this model started; null before AI-703 or none. */
  eval: CatalogModelEval.nullable().default(null),
});
export type CatalogModel = z.infer<typeof CatalogModel>;

/** An alias the catalog keeps current: Claude Code's family names. */
export const CatalogAlias = z.enum(["opus", "sonnet", "haiku", "fable"]);
export type CatalogAlias = z.infer<typeof CatalogAlias>;

export const ModelCatalog = z.object({
  /** Alias → the model id it names now. */
  aliases: z.partialRecord(CatalogAlias, CatalogModelId),
  /** Every priced model, keyed by id. */
  models: z.record(CatalogModelId, CatalogModel),
  /** When the refresh last read a provider's list successfully; null before the first. */
  checkedAt: Timestamp.nullable(),
});
export type ModelCatalog = z.infer<typeof ModelCatalog>;

/** The catalog as stored, stamped with when it was last saved (optimistic concurrency). */
export const StoredModelCatalog = ModelCatalog.extend({ updatedAt: Timestamp });
export type StoredModelCatalog = z.infer<typeof StoredModelCatalog>;

/** Andy's price confirm (web and MCP): the price, and the `updatedAt` the caller read. */
export const ConfirmModelPriceRequest = z.object({
  price: ModelPrice,
  ifUpdatedAt: Timestamp.nullable(),
});
export type ConfirmModelPriceRequest = z.infer<typeof ConfirmModelPriceRequest>;

/**
 * Most models one provider list read keeps (ADR-0028).
 * @public Used by @andy/api through `exports.gen.ts`, which knip doesn't follow.
 */
export const MODEL_CATALOG_MAX_LISTED = 500;
/**
 * Most models the catalog holds; past it the oldest non-alias models drop off.
 * @public Used by @andy/domain through `exports.gen.ts`, which knip doesn't follow.
 */
export const MODEL_CATALOG_MAX_MODELS = 100;
