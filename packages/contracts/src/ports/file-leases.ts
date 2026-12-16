import type { FileLeaseState } from "../entities/file-leases";

// ── FileLeaseStore ───────────────────────────────────────────────────────────
// File leases per project (AI-847, ADR-0307). One record per project. Storage only: the overlap
// rule, expiry and caps live in @andy/domain (`FileLeases`). A write is a compare-and-set on
// `version`, so two schedulers can't both take overlapping leases.

export interface FileLeaseStore {
  /** The project's leases; the empty record, version 0, when none is stored. */
  get(projectId: string): Promise<FileLeaseState>;
  /**
   * Stores `next` (its `projectId` names the record) only if the stored version is still
   * `ifVersion` (0: nothing stored), stamping `version` to `ifVersion + 1`; returns what was
   * stored. Anything else throws WorkTrackerError `conflict` and writes nothing.
   */
  put(next: FileLeaseState, ifVersion: number): Promise<FileLeaseState>;
}
