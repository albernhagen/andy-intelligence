import type { ModelCatalog, StoredModelCatalog } from "../entities/model-catalog";

// ── ModelCatalogStore ────────────────────────────────────────────────────────
// The model catalog (AI-477): one global document. Storage only: what changes it and what each
// change records live in @andy/domain. Errors are WorkTrackerError (`conflict`); any other
// failure throws, and callers fall back to the code's catalog for reads.

export interface ModelCatalogStore {
  /** The stored catalog, or null while none is stored (callers use the code's default). */
  get(): Promise<StoredModelCatalog | null>;
  /**
   * Stores the catalog and stamps `updatedAt` (always later than the one it replaces).
   * `ifUpdatedAt` is the `updatedAt` the caller read, null when none was stored; anything else is
   * stale and refused with `conflict`, and nothing is written.
   */
  put(catalog: ModelCatalog, ifUpdatedAt: string | null): Promise<StoredModelCatalog>;
}
