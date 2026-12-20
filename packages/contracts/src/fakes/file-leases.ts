import { FileLeaseState, emptyFileLeases } from "../entities/file-leases";
import { WorkTrackerError } from "../ports";
import type { FileLeaseStore } from "../ports/file-leases";

/**
 * In-memory FileLeaseStore. Each method reads and writes without an await in between, so
 * concurrent puts are atomic in one process, like the real store's transaction.
 */
export class InMemoryFileLeaseStore implements FileLeaseStore {
  private readonly records = new Map<string, FileLeaseState>();

  async get(projectId: string): Promise<FileLeaseState> {
    return structuredClone(this.records.get(projectId) ?? emptyFileLeases(projectId));
  }

  async put(next: FileLeaseState, ifVersion: number): Promise<FileLeaseState> {
    const current = this.records.get(next.projectId)?.version ?? 0;
    if (current !== ifVersion) {
      throw new WorkTrackerError(
        "conflict",
        `the file leases of ${next.projectId} changed since they were read`,
      );
    }
    const stored = FileLeaseState.parse({ ...next, version: ifVersion + 1 });
    this.records.set(next.projectId, stored);
    return structuredClone(stored);
  }
}
