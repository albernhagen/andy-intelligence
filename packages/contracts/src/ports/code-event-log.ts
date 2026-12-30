import type { CodeHostEvent } from "../entities";

// Webhook deliveries from the code host, recorded once each (ADR-0041). Later slices react to
// them (Run completion, PR outcome).

export type RecordResult = "recorded" | "duplicate";

export interface CodeEventLog {
  /**
   * Stores the event under its delivery ID, atomically. A delivery ID seen before is a no-op
   * that returns "duplicate" and leaves the first record unchanged (replays, redeliveries).
   */
  record(event: CodeHostEvent): Promise<RecordResult>;
  get(deliveryId: string): Promise<CodeHostEvent | null>;
}
