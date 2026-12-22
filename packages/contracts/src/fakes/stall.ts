import { recordedStalls, type FoundStall, type Stall, type StallAction } from "../entities/stall";
import { STALL_OPEN_READ_MAX, type StallStore } from "../ports/stall";

/** In-memory StallStore (AI-987): synchronous updates, so atomic within one process. */
export class InMemoryStallStore implements StallStore {
  private readonly rows = new Map<string, Stall>();

  private key(projectId: string, ticketId: string) {
    return `${projectId}\u0000${ticketId}`;
  }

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
    const closed = found
      .map((f) => this.rows.get(this.key(projectId, f.ticketId)))
      .filter((s): s is Stall => !!s && !s.open);
    for (const s of recordedStalls(
      projectId,
      [...this.open(projectId), ...closed],
      found,
      unjudged,
      now,
    )) {
      this.rows.set(this.key(projectId, s.ticketId), s);
    }
  }

  async setAction(projectId: string, ticketId: string, action: StallAction): Promise<void> {
    const row = this.rows.get(this.key(projectId, ticketId));
    if (row) this.rows.set(this.key(projectId, ticketId), { ...row, action: { ...action } });
  }

  async startedSince(projectId: string, since: string): Promise<number> {
    return [...this.rows.values()].filter(
      (s) =>
        s.projectId === projectId &&
        s.action?.kind === "started" &&
        Date.parse(s.action.at) >= Date.parse(since),
    ).length;
  }
}
