import { BaselineConfig } from "../entities/baseline-config";
import type { BaselineConfigStore } from "../ports/baseline-config";
import { WorkTrackerError } from "../ports";

/** In-memory BaselineConfigStore (AI-582): one config per project id. */
export class InMemoryBaselineConfigStore implements BaselineConfigStore {
  private readonly configs = new Map<string, BaselineConfig>();

  async get(projectId: string): Promise<BaselineConfig | null> {
    const config = this.configs.get(projectId);
    return config ? structuredClone(config) : null;
  }

  async put(config: BaselineConfig, expectedUpdatedAt: string | null): Promise<BaselineConfig> {
    const parsed = BaselineConfig.parse(config);
    const stored = this.configs.get(parsed.projectId)?.updatedAt ?? null;
    if (stored !== expectedUpdatedAt) {
      throw new WorkTrackerError(
        "conflict",
        "the platform files configuration changed since it was read",
      );
    }
    this.configs.set(parsed.projectId, parsed);
    return structuredClone(parsed);
  }
}
