import { CHANGE_RECORD_LIMITS, ChangeRecord } from "../entities/change-records";
import type { ChangeRecordStore } from "../ports/change-records";

/** In-memory ChangeRecordStore (AI-941): synchronous updates, so atomic within one process. */
export class InMemoryChangeRecordStore implements ChangeRecordStore {
  private readonly rows = new Map<string, ChangeRecord>();

  private key(sourceProjectId: string, id: string): string {
    return `${sourceProjectId}/${id}`;
  }

  async create(record: ChangeRecord): Promise<boolean> {
    const r = ChangeRecord.parse(record);
    const key = this.key(r.sourceProjectId, r.id);
    if (this.rows.has(key)) return false;
    this.rows.set(key, r);
    return true;
  }

  async get(sourceProjectId: string, id: string): Promise<ChangeRecord | null> {
    const r = this.rows.get(this.key(sourceProjectId, id));
    return r ? structuredClone(r) : null;
  }

  async put(record: ChangeRecord): Promise<void> {
    const r = ChangeRecord.parse(record);
    this.rows.set(this.key(r.sourceProjectId, r.id), r);
  }

  async listDue(sourceProjectId: string, at: string, limit: number): Promise<ChangeRecord[]> {
    return this.of(sourceProjectId)
      .filter((r) => r.dueAt !== null && r.dueAt <= at)
      .sort((a, b) => (a.dueAt ?? "").localeCompare(b.dueAt ?? ""))
      .slice(0, Math.max(0, limit));
  }

  async listForSource(sourceProjectId: string, limit: number): Promise<ChangeRecord[]> {
    return this.of(sourceProjectId)
      .sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))
      .slice(0, Math.max(0, Math.min(limit, CHANGE_RECORD_LIMITS.listed)));
  }

  private of(sourceProjectId: string): ChangeRecord[] {
    return [...this.rows.values()]
      .filter((r) => r.sourceProjectId === sourceProjectId)
      .map((r) => structuredClone(r));
  }
}
