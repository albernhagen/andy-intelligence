import {
  ladderOf,
  recordedStalls,
  sameLadder,
  type FoundStall,
  type Stall,
  type StallAction,
  type StallLadder,
} from "../entities/stall";
import {
  STALL_ACTED_READ_MAX,
  STALL_CLOSED_READ_MAX,
  STALL_OPEN_READ_MAX,
  type StallStore,
} from "../ports/stall";

/** In-memory StallStore (AI-987): synchronous updates, so atomic within one process. */
const rowKey = (projectId: string, ticketId: string) => `${projectId}\u0000${ticketId}`;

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
    const known = found.flatMap((f) => {
      const row = this.rows.get(rowKey(projectId, f.ticketId));
      return row ? [row] : [];
    });
    for (const s of recordedStalls(
      projectId,
      { open: this.open(projectId), known },
      found,
      unjudged,
      now,
    )) {
      this.rows.set(rowKey(projectId, s.ticketId), s);
    }
  }

  async setAction(projectId: string, ticketId: string, action: StallAction): Promise<void> {
    const row = this.rows.get(rowKey(projectId, ticketId));
    if (row) this.rows.set(rowKey(projectId, ticketId), { ...row, action: { ...action } });
  }

  async writeLadder(
    projectId: string,
    ticketId: string,
    expected: StallLadder | null,
    next: StallLadder,
  ): Promise<boolean> {
    const row = this.rows.get(rowKey(projectId, ticketId));
    if (!row?.open || row.firstSeenAt !== next.stallSince) return false;
    if (!sameLadder(ladderOf(row), expected)) return false;
    this.rows.set(rowKey(projectId, ticketId), { ...row, ladder: structuredClone(next) });
    return true;
  }

  async listActedSince(
    projectId: string,
    since: string,
    max = STALL_ACTED_READ_MAX,
  ): Promise<Stall[]> {
    return [...this.rows.values()]
      .filter((s) => s.projectId === projectId && s.action !== null && s.action.at >= since)
      .sort((a, b) => (a.action?.at ?? "").localeCompare(b.action?.at ?? ""))
      .slice(0, Math.min(max, STALL_ACTED_READ_MAX))
      .map((s) => structuredClone(s));
  }

  async listClosedSince(
    projectId: string,
    since: string,
    max = STALL_CLOSED_READ_MAX,
  ): Promise<Stall[]> {
    return [...this.rows.values()]
      .filter((s) => s.projectId === projectId && s.closedAt !== null && s.closedAt >= since)
      .sort((a, b) => (a.closedAt ?? "").localeCompare(b.closedAt ?? ""))
      .slice(0, Math.min(max, STALL_CLOSED_READ_MAX))
      .map((s) => structuredClone(s));
  }
}
