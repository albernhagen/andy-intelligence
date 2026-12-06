import { BaselineConfig } from "../entities/baseline-config";
import type { BaselineConfigStore } from "../ports/baseline-config";

/** In-memory BaselineConfigStore (AI-582): one config per project id. */
export class InMemoryBaselineConfigStore implements BaselineConfigStore {
  private readonly configs = new Map<string, BaselineConfig>();

  async get(projectId: string): Promise<BaselineConfig | null> {
    const config = this.configs.get(projectId);
    return config ? structuredClone(config) : null;
  }

  async put(config: BaselineConfig): Promise<BaselineConfig> {
    const parsed = BaselineConfig.parse(config);
    this.configs.set(parsed.projectId, parsed);
    return structuredClone(parsed);
  }
}
