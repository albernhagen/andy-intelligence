import {
  CatalogModelEval,
  configChangeId,
  CONFIG_CHANGE_LIST_MAX,
  ConfigChange,
  GLOBAL_ENTITY_ID,
  ModelPrice,
  WorkTrackerError,
  notFound,
  type ConfigChangeLog,
  type EventActor,
  type ModelCatalog,
  type ModelCatalogStore,
} from "@andy/contracts";
import { CONFIG_CHANGE_NOT_RECORDED, changeActor } from "./config-changes";
import {
  DEFAULT_MODEL_CATALOG,
  formatModelPrice,
  mergeCatalog,
  refreshCatalog,
  setPrice,
  type AliasMove,
} from "./model-catalog";
import { requireCan } from "./permissions";

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "model-catalog", ...fields }));
}

/** The ConfigChange entity of a model catalog change (AI-477); its `entityId` is global. */
export const MODEL_CATALOG_ENTITY = "model-catalog";

/** The catalog in force, and the stamp to pass back when saving (null: none stored yet). */
export interface CatalogRead {
  catalog: ModelCatalog;
  source: "default" | "stored";
  updatedAt: string | null;
}

/** How long a read is reused for the hot paths (chat, run costs): one store read a minute. */
export const MODEL_CATALOG_CACHE_MS = 60_000;

/**
 * The model catalog (AI-477): stored over the code's default (`mergeCatalog`). Reads never fail:
 * an unreadable store logs and gives the code's catalog, whose prices are the shipped ones. The
 * weekly refresh moves aliases (actor `scout`), copying a new version's price with nothing to
 * confirm (AI-1330); Andy may correct a price (owner only, `change_routing`). Each change appends a global ConfigChange (entity `model-catalog`).
 */
export class ModelCatalogService {
  private cached: { at: number; read: CatalogRead } | null = null;

  constructor(
    /** Null where none is configured (tests, local dev): the code's catalog, read-only. */
    private readonly store: ModelCatalogStore | null,
    private readonly changes: ConfigChangeLog | null,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => configChangeId(),
  ) {}

  /**
   * The catalog in force. A store that can't be read gives the last good read (stale) when there
   * is one, else the code's catalog: never a silent jump back to older aliases.
   */
  async read(): Promise<CatalogRead> {
    try {
      return await this.readStrict();
    } catch (err) {
      log("ERROR", "model catalog unreadable; using the last read or the code's catalog", {
        error: String(err),
      });
      return (
        this.cached?.read ?? { catalog: DEFAULT_MODEL_CATALOG, source: "default", updatedAt: null }
      );
    }
  }

  /** The stored catalog over the code's; throws when the store can't be read. */
  private async readStrict(): Promise<CatalogRead> {
    if (!this.store) return { catalog: DEFAULT_MODEL_CATALOG, source: "default", updatedAt: null };
    const stored = await this.store.get();
    if (!stored) return { catalog: DEFAULT_MODEL_CATALOG, source: "default", updatedAt: null };
    const { updatedAt, ...catalog } = stored;
    const read: CatalogRead = { catalog: mergeCatalog(catalog), source: "stored", updatedAt };
    this.cached = { at: this.now().getTime(), read };
    return read;
  }

  /** The catalog alone, reused for MODEL_CATALOG_CACHE_MS: for chat and run costs. */
  async catalog(): Promise<ModelCatalog> {
    const hit = this.cached;
    if (hit && this.now().getTime() - hit.at < MODEL_CATALOG_CACHE_MS) return hit.read.catalog;
    return (await this.read()).catalog;
  }

  /**
   * Applies a provider's listed model ids (the weekly refresh): moves aliases, copies prices for
   * new versions, stamps `checkedAt`, and logs one change per moved alias. A conflicting save (Andy
   * corrected a price meanwhile) is retried once on a fresh read. An unreadable store throws:
   * the refresh never writes over the stored catalog from a fallback read.
   */
  async refresh(listedIds: readonly string[]): Promise<AliasMove[]> {
    const store = this.requireStore();
    for (let attempt = 0; ; attempt += 1) {
      const before = await this.readStrict();
      const { catalog, moves } = refreshCatalog(before.catalog, listedIds, this.now());
      try {
        await store.put(catalog, before.updatedAt);
      } catch (err) {
        if (attempt === 0 && err instanceof WorkTrackerError && err.code === "conflict") continue;
        throw err;
      }
      this.cached = null;
      for (const m of moves) {
        const priced = catalog.models[m.to];
        await this.record(
          { [m.alias]: { from: m.from, to: m.to } },
          "scout",
          m.priceCopied && priced
            ? `${m.to} is the newest ${m.alias}. Its price, ${formatModelPrice(priced.price)}, is copied from ${m.from}.`
            : `${m.to} is the newest ${m.alias}.`,
        );
      }
      return moves;
    }
  }

  /**
   * AI-703: records on each moved-to model the eval run the move started, or why none did. The
   * system's own write after a refresh; a conflicting save is retried once on a fresh read.
   */
  async noteEval(modelIds: readonly string[], note: CatalogModelEval): Promise<void> {
    if (modelIds.length === 0) return;
    const store = this.requireStore();
    const parsed = CatalogModelEval.parse(note);
    for (let attempt = 0; ; attempt += 1) {
      const before = await this.readStrict();
      const models = { ...before.catalog.models };
      for (const id of modelIds) {
        const m = models[id];
        if (m) models[id] = { ...m, eval: parsed };
      }
      try {
        await store.put({ ...before.catalog, models }, before.updatedAt);
      } catch (err) {
        if (attempt === 0 && err instanceof WorkTrackerError && err.code === "conflict") continue;
        throw err;
      }
      this.cached = null;
      return;
    }
  }

  /**
   * Andy's correction of `modelId`'s price: stored as its list price. `ifUpdatedAt` is the stamp the caller read;
   * another save since is a `conflict` (409) and nothing changes.
   */
  async setPrice(
    modelId: string,
    price: ModelPrice,
    ifUpdatedAt: string | null,
    actor: EventActor,
  ): Promise<CatalogRead> {
    requireCan(actor, "change_routing", null);
    const store = this.requireStore();
    const parsed = ModelPrice.parse(price);
    const before = await this.readStrict();
    if (before.updatedAt !== ifUpdatedAt) {
      throw new WorkTrackerError("conflict", "the model catalog changed since it was read");
    }
    const old = Object.hasOwn(before.catalog.models, modelId)
      ? before.catalog.models[modelId]
      : undefined;
    const next = setPrice(before.catalog, modelId, parsed);
    if (!old || !next) throw notFound("model", modelId);
    const saved = await store.put(next, ifUpdatedAt);
    this.cached = null;
    const { updatedAt, ...catalog } = saved;
    await this.record(
      { [modelId]: { from: old.price, to: parsed } },
      actor,
      `Price for ${modelId}: ${formatModelPrice(parsed)}.`,
    );
    return { catalog: mergeCatalog(catalog), source: "stored", updatedAt };
  }

  /** The catalog's changes, newest first, at most `limit` (capped, ADR-0028). */
  async changeLog(limit = CONFIG_CHANGE_LIST_MAX): Promise<ConfigChange[]> {
    if (!this.changes) return [];
    return this.changes.listGlobal(MODEL_CATALOG_ENTITY, limit);
  }

  /** Appends a change; the catalog is already saved, so a failure only logs (with the diff). */
  private async record(
    diff: Record<string, { from: unknown; to: unknown }>,
    actor: EventActor | "scout",
    reason: string,
  ): Promise<void> {
    if (!this.changes) return;
    const at = this.now().toISOString();
    const id = this.newId();
    try {
      await this.changes.append(
        ConfigChange.parse({
          id,
          entity: MODEL_CATALOG_ENTITY,
          entityId: GLOBAL_ENTITY_ID,
          projectId: null,
          diff,
          actor: actor === "scout" ? "scout" : changeActor(actor),
          reason,
          status: "applied",
          createdAt: at,
          appliedAt: at,
        }),
      );
      log("INFO", "model catalog changed", { configChangeId: id, diff, by: actor });
    } catch (err) {
      log("ERROR", CONFIG_CHANGE_NOT_RECORDED, { configChangeId: id, diff, error: String(err) });
    }
  }

  private requireStore(): ModelCatalogStore {
    if (!this.store) throw new WorkTrackerError("conflict", "no model catalog store is configured");
    return this.store;
  }
}
