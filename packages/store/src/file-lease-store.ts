import type { Firestore } from "@google-cloud/firestore";
import {
  FileLeaseState,
  WorkTrackerError,
  emptyFileLeases,
  type FileLeaseStore,
} from "@andy/contracts";

/**
 * `fileLeases/{projectId}` (AI-847, ADR-0307): one document per project, holding every lease
 * its tickets hold. Server-only, like every collection (the rules deny all client access). A
 * new collection with no queries: no index, nothing to migrate, no SCHEMA_VERSION bump.
 */
export const FILE_LEASES_COLLECTION = "fileLeases";

/** FileLeaseStore on Firestore: a read is one get; a put is one transaction (compare-and-set). */
export class FirestoreFileLeaseStore implements FileLeaseStore {
  constructor(private readonly db: Firestore) {}

  private doc(projectId: string) {
    return this.db.collection(FILE_LEASES_COLLECTION).doc(encodeURIComponent(projectId));
  }

  /** Every read is parsed, like the other stores' converters. */
  private static parsed(data: unknown): FileLeaseState | null {
    return data === undefined ? null : FileLeaseState.parse(data);
  }

  async get(projectId: string): Promise<FileLeaseState> {
    const data = (await this.doc(projectId).get()).data();
    return FirestoreFileLeaseStore.parsed(data) ?? emptyFileLeases(projectId);
  }

  async put(next: FileLeaseState, ifVersion: number): Promise<FileLeaseState> {
    const ref = this.doc(next.projectId);
    return this.db.runTransaction(async (tx) => {
      const current = FirestoreFileLeaseStore.parsed((await tx.get(ref)).data())?.version ?? 0;
      if (current !== ifVersion) {
        throw new WorkTrackerError(
          "conflict",
          `the file leases of ${next.projectId} changed since they were read`,
        );
      }
      const stored = FileLeaseState.parse({ ...next, version: ifVersion + 1 });
      tx.set(ref, stored);
      return stored;
    });
  }
}
