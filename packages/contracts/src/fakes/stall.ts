import { recordedStalls, type FoundStall, type Stall } from "../entities/stall";
import { STALL_OPEN_READ_MAX, type StallStore } from "../ports/stall";

/** In-memory StallStore (AI-987): synchronous updates, so atomic within one process. */
export class InMemoryStallStore implements StallStore {
  private readonly rows = new Map<string, Stall>();

  private open(projectId: string): Stall[] {
    return [...this.rows.values()]
      .filter((s) => s.projectId === projectId && s.open)
      .sort((a, b) => a.ticketKey.localeCompare(b.ticketKey));
  }

  async listOpen(projectId: string, max = STALL_OPEN_READ_MAX): Promise<Stall[]> {
    return this.open(projectId)
      .slice(0, Math.min(max, STALL_OPEN_READ_MAX))
      .map((s) => structuredClone(s));
  }

  async record(
    projectId: string,
    found: readonly FoundStall[],
    unjudged: readonly string[],
    now: string,
  ): Promise<void> {
    for (const s of recordedStalls(projectId, this.open(projectId), found, unjudged, now)) {
      this.rows.set(`${projectId}\u0000${s.ticketId}`, s);
    }
  }
}
