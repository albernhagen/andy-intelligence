import type { z } from "zod";
import type { ProviderKey } from "../entities";

// Plain interface (no contract suite yet, ADR-0012).

export interface CostEvent {
  runId: string;
  provider: z.infer<typeof ProviderKey>;
  costUsd: number;
  isEstimate: boolean;
}

export interface Telemetry {
  recordCost(event: CostEvent): void;
}
