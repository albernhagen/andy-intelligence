import {
  MAX_STAGE_MOVE_BATCH,
  MAX_STORED_STAGE_MOVES,
  Stage,
  type StageMove,
  type StageMoveStore,
  type StoredStageMoves,
  type Ticket,
  type TicketEvent,
  type WorkTracker,
} from "@andy/contracts";

/**
 * Each changed ticket's stage moves for the dashboards (AI-625, ADR-0228). A stage move always
 * changes the ticket, so moves read at the ticket's current `updatedAt` are still current. They
 * are kept on the instance (AI-318) and stored (`StageMoveStore`), so a dashboard reads each
 * changed ticket's history once, whichever instance serves it, and then one record per ticket.
 */

/** Tickets one dashboard read asks for, the most recently changed first (ADR-0028). */
export const MAX_DASHBOARD_TICKETS = MAX_STAGE_MOVE_BATCH;
/** Histories one dashboard read re-reads and stores; past it the ticket figures are partial. */
export const MAX_HISTORY_READS = 2_000;
/** Histories read at once. */
const READS_AT_ONCE = 25;
/** Moves kept per instance (ADR-0028); the least recently used goes first past it. */
export const MAX_CACHED_HISTORIES = 5_000;
/**
 * A history read this soon after the ticket's last change may have missed a second write in
 * the same millisecond (same `updatedAt`), so its record is not trusted: it is read again.
 */
const SETTLE_MS = 1_000;

/** A stored move as the dashboard figures read it: a `stage_changed` event. */
const asEvent = (ticketId: string, m: StageMove): TicketEvent => ({
  id: m.id,
  ticketId,
  kind: "stage_changed",
  actor: "system",
  runId: null,
  body: null,
  data: { from: m.from, to: m.to },
  createdAt: m.at,
});

/**
 * A stored Needs-you raise as the weekly outcomes read it (AI-1184): the `fields_changed` event
 * that set the flag, its diff cut to that one field. Every other figure reads only
 * `stage_changed` events, so these pass them by.
 */
const raiseEvent = (ticketId: string, at: string, i: number): TicketEvent => ({
  id: `${ticketId}-raise-${i}`,
  ticketId,
  kind: "fields_changed",
  actor: "system",
  runId: null,
  body: null,
  data: { diff: { needsAttention: { from: false, to: true } } },
  createdAt: at,
});

/** Moves and raises as one history, oldest first. */
const history = (ticketId: string, moves: TicketEvent[], raises: readonly string[]) =>
  [...moves, ...raises.map((at, i) => raiseEvent(ticketId, at, i))].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );

function asMove(e: TicketEvent): StageMove[] {
  const from = e.data.from === null ? null : Stage.safeParse(e.data.from);
  const to = Stage.safeParse(e.data.to);
  if (!to.success || (from !== null && !from.success)) return [];
  return [{ id: e.id, from: from?.data ?? null, to: to.data, at: e.createdAt }];
}

/** A ticket's cached moves are read again after this long (its own hour: the snapshots' full read is 6, AI-709). */
export const STAGE_MOVES_MAX_AGE_MS = 60 * 60_000;

/**
 * True when the record was read at the ticket's current `updatedAt`, settled, and holds the
 * ticket's raises (a record from before AI-1184 has none, so it is read again).
 */
const current = (r: StoredStageMoves, t: Ticket) =>
  r.raises !== undefined &&
  r.ticketUpdatedAt === t.updatedAt &&
  Date.parse(r.readAt) - Date.parse(t.updatedAt) >= SETTLE_MS;

export class DashboardStageMoves {
  /** By ticket id: the moves at a ticket's `updatedAt`, and when this instance got them. */
  private readonly cache = new Map<
    string,
    { updatedAt: string; at: number; moves: TicketEvent[] }
  >();

  constructor(
    private readonly tracker: Pick<WorkTracker, "listStageChanges" | "listNeedsYouRaises">,
    private readonly store: StageMoveStore,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The stage moves and Needs-you raises (oldest first) of each ticket, from this instance's
   * cache, then the store, then the ticket's history (stored for next time), at most `MAX_HISTORY_READS` histories.
   * `complete` is false when some tickets got no moves.
   */
  async forTickets(
    projectId: string,
    tickets: readonly Ticket[],
  ): Promise<{ moves: Map<string, readonly TicketEvent[]>; complete: boolean }> {
    const moves = new Map<string, readonly TicketEvent[]>();
    const asked = tickets.slice(0, MAX_DASHBOARD_TICKETS);
    const notCached = asked.filter((t) => {
      const hit = this.cached(t);
      if (hit) moves.set(t.id, hit);
      return !hit;
    });
    const stored = new Map(
      (
        await this.store.get(
          projectId,
          notCached.map((t) => t.id),
        )
      ).map((r) => [r.ticketId, r]),
    );
    const toRead: Ticket[] = [];
    for (const t of notCached) {
      const record = stored.get(t.id);
      if (record && current(record, t)) {
        const events = history(
          t.id,
          record.moves.map((m) => asEvent(t.id, m)),
          record.raises ?? [],
        );
        moves.set(t.id, events);
        this.remember(t, events);
      } else {
        toRead.push(t);
      }
    }
    const reading = toRead.slice(0, MAX_HISTORY_READS);
    const fresh: StoredStageMoves[] = [];
    for (let i = 0; i < reading.length; i += READS_AT_ONCE) {
      await Promise.all(
        reading.slice(i, i + READS_AT_ONCE).map(async (t) => {
          const readAt = new Date(this.now()).toISOString();
          // AI-816: only the stage moves, not every comment and task event.
          // AI-1184: and the raise times, one more narrow read per ticket.
          const [stageChanges, raised] = await Promise.all([
            this.tracker.listStageChanges(projectId, t.id),
            this.tracker.listNeedsYouRaises(projectId, t.id),
          ]);
          const raises = raised.slice(-MAX_STORED_STAGE_MOVES);
          const events = history(t.id, stageChanges, raises);
          moves.set(t.id, events);
          this.remember(t, events);
          fresh.push({
            projectId,
            ticketId: t.id,
            ticketUpdatedAt: t.updatedAt,
            readAt,
            moves: stageChanges.flatMap(asMove).slice(-MAX_STORED_STAGE_MOVES),
            raises,
          });
        }),
      );
    }
    // A failed store write only costs the next read another history read.
    await this.store.put(fresh).catch((err: unknown) =>
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "stage moves not stored; the next dashboard read reads them again",
          component: "dashboard-stage-moves",
          projectId,
          error: String(err),
        }),
      ),
    );
    return { moves, complete: moves.size === tickets.length };
  }

  /** The cached moves while the ticket's `updatedAt` is unchanged and the entry under an hour old. */
  private cached(t: Ticket): TicketEvent[] | null {
    const hit = this.cache.get(t.id);
    if (!hit) return null;
    this.cache.delete(t.id);
    if (hit.updatedAt !== t.updatedAt || this.now() - hit.at >= STAGE_MOVES_MAX_AGE_MS) return null;
    this.cache.set(t.id, hit);
    return hit.moves;
  }

  private remember(t: Ticket, moves: TicketEvent[]): void {
    this.cache.set(t.id, { updatedAt: t.updatedAt, at: this.now(), moves });
    if (this.cache.size > MAX_CACHED_HISTORIES) {
      for (const key of this.cache.keys()) {
        this.cache.delete(key);
        break;
      }
    }
  }
}
