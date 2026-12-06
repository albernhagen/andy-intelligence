import type { BaselineConfig } from "../entities/baseline-config";

// ── BaselineConfigStore ──────────────────────────────────────────────────────
// One baseline config per project (AI-582, ADR-0217). Storage only: which settings are allowed
// (the security floor, reasons) and who may write live in `packages/domain` `baseline-config.ts`
// and the API. A project with no document follows the baseline in full. Any failure throws.

export interface BaselineConfigStore {
  /** The project's config, or null when it has none (everything follows the baseline). */
  get(projectId: string): Promise<BaselineConfig | null>;
  /** Stores the config, replacing any earlier one. */
  put(config: BaselineConfig): Promise<BaselineConfig>;
}
