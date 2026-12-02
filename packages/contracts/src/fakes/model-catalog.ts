import { ModelCatalog, StoredModelCatalog } from "../entities/model-catalog";
import { nextSpendCapsStamp } from "../entities/spend-caps";
import { WorkTrackerError } from "../ports";
import type { ModelCatalogStore } from "../ports/model-catalog";

/** In-memory ModelCatalogStore: no await between read and write, so puts are atomic. */
export class InMemoryModelCatalogStore implements ModelCatalogStore {
  private stored: StoredModelCatalog | null = null;

  constructor(private readonly now: () => Date = () => new Date()) {}

  async get(): Promise<StoredModelCatalog | null> {
    return this.stored ? structuredClone(this.stored) : null;
  }

  async put(catalog: ModelCatalog, ifUpdatedAt: string | null): Promise<StoredModelCatalog> {
    const parsed = ModelCatalog.parse(catalog);
    const current = this.stored?.updatedAt ?? null;
    if (current !== ifUpdatedAt) {
      throw new WorkTrackerError("conflict", "the model catalog changed since it was read");
    }
    this.stored = StoredModelCatalog.parse({
      ...parsed,
      updatedAt: nextSpendCapsStamp(current, this.now()),
    });
    return structuredClone(this.stored);
  }
}
