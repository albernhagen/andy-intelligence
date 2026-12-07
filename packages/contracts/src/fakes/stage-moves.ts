import { StoredStageMoves } from "../entities/stage-moves";
import { MAX_STAGE_MOVE_BATCH, type StageMoveStore } from "../ports/stage-moves";

/** In-memory StageMoveStore. */
export class InMemoryStageMoveStore implements StageMoveStore {
  private readonly records = new Map<string, StoredStageMoves>();

  async get(projectId: string, ticketIds: readonly string[]): Promise<StoredStageMoves[]> {
    if (ticketIds.length > MAX_STAGE_MOVE_BATCH) throw new Error("too many tickets asked");
    return structuredClone(ticketIds.flatMap((id) => this.records.get(`${projectId}/${id}`) ?? []));
  }

  async put(records: readonly StoredStageMoves[]): Promise<void> {
    if (records.length > MAX_STAGE_MOVE_BATCH) throw new Error("too many records");
    const parsed = records.map((r) => StoredStageMoves.parse(r));
    for (const r of parsed) this.records.set(`${r.projectId}/${r.ticketId}`, r);
  }
}
