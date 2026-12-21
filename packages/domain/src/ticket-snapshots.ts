import {
  compareRanks,
  type ProjectVersions,
  type Ticket,
  type TicketFilter,
  type TicketSnapshotStore,
  type WorkTracker,
} from "@andy/contracts";
import { PROJECT_CACHE_MAX_AGE_MS } from "./project-versions";

/**
 * Each project's tickets, kept per instance and refreshed by what changed (AI-317: board and
 * ticket list re-read every ticket after any change). The first read of a project reads every
 * ticket; after that, each new project version reads only the tickets changed since the newest
 * one seen, so a poll after one write reads a few documents however big the project is.
 * Tickets are never deleted (archiving is a change), so merging changes keeps the set whole.
 */

/**
 * The changed-since query starts this far before the newest change seen. A write stamped by
 * another instance's clock, or one still committing when the last query ran, lands within it.
 */
export const SNAPSHOT_OVERLAP_MS = 60_000;
/**
 * A snapshot this old is read again in full, bounding any drift (ADR-0028). Six hours, not one
 * (AI-709): the hourly read of every ticket of every project was about a quarter of all reads,
 * and it only backs up the changed-since read, whose overlap already covers late writes.
 */
export const SNAPSHOT_FULL_READ_MS = 6 * 60 * 60_000;
/** Projects kept per instance; the least recently read goes first past it (ADR-0028). */
export const SNAPSHOT_MAX_PROJECTS = 200;
/**
 * A warm instance stores its snapshot again after a change at most this often (AI-903), so a new
 * instance that loads the stored copy reads at most about this much of changes on top.
 */
export const SNAPSHOT_SAVE_MS = 10 * 60_000;
/** The version a snapshot loaded from the store holds: no real version, so changes are read. */
const STORED_VERSION = -1;

interface Snapshot {
  byId: Map<string, Ticket>;
  /** The newest `updatedAt` seen. */
  newest: string;
  /** The project version this snapshot is current for. */
  version: number;
  loadedAt: number;
  /** When it last read changes (or loaded): past the cache's max age it reads changes again. */
  refreshedAt: number;
  sorted: Ticket[];
  /** When this snapshot was last stored (AI-903); 0 when never. */
  savedAt: number;
}

export class TicketSnapshots {
  private readonly projects = new Map<string, Snapshot>();
  /**
   * Full reads under way, per project (AI-797): a page load or a burst of webhooks asks for the
   * same project's tickets several times at once, and each started its own full read (66 of 95
   * full reads in a day were such repeats, about 780 documents each). They share one now.
   */
  private readonly loading = new Map<string, Promise<Snapshot>>();

  constructor(
    private readonly tracker: WorkTracker,
    private readonly now: () => number = Date.now,
    /**
     * AI-903, ADR-0302: each project's snapshot, stored, so a new instance (every deploy, every
     * start from idle) loads it in a few reads instead of reading every ticket. Null: not stored.
     */
    private readonly stored: TicketSnapshotStore | null = null,
  ) {}

  /** Whether the project's snapshot is loaded on this instance. */
  has(projectId: string): boolean {
    return this.projects.has(projectId);
  }

  /**
   * Whether the project's snapshot is here, loading the stored copy when it isn't (AI-1040): a
   * few reads, then the changes since it was stored. False when none is stored (or it is past
   * its full read), so the caller can take a narrower read than every ticket; that miss is
   * remembered for `SNAPSHOT_SAVE_MS` so it costs one read per window, not one per call.
   */
  async hold(projectId: string): Promise<boolean> {
    if (this.projects.has(projectId)) return true;
    const loading = this.loading.get(projectId);
    if (loading)
      return loading.then(
        () => true,
        () => false,
      );
    if (!this.stored) return false;
    const missedAt = this.storedMissedAt.get(projectId);
    if (missedAt !== undefined && this.now() - missedAt < SNAPSHOT_SAVE_MS) return false;
    const holding = this.holding.get(projectId) ?? this.loadStored(projectId);
    this.holding.set(projectId, holding);
    try {
      return await holding;
    } finally {
      this.holding.delete(projectId);
    }
  }

  private readonly holding = new Map<string, Promise<boolean>>();
  private readonly storedMissedAt = new Map<string, number>();

  private async loadStored(projectId: string): Promise<boolean> {
    const snap = await this.readStored(projectId);
    if (this.projects.has(projectId)) return true;
    if (!snap) {
      this.storedMissedAt.set(projectId, this.now());
      if (this.storedMissedAt.size > SNAPSHOT_MAX_PROJECTS) this.storedMissedAt.clear();
      return false;
    }
    this.storedMissedAt.delete(projectId);
    this.keep(projectId, snap);
    return true;
  }

  /** The project's tickets (archived too) at `version`, sorted by rank. */
  async tickets(projectId: string, version: number): Promise<Ticket[]> {
    const snap = this.projects.get(projectId);
    if (!snap || this.now() - snap.loadedAt >= SNAPSHOT_FULL_READ_MS) {
      const loaded = await this.readAllOnce(projectId, version, snap ? "snapshot too old" : null);
      // A shared read started for an older version may predate this caller's own write: read
      // what changed since, as for any newer version (the snapshot is fresh now).
      return loaded.version === version ? loaded.sorted : this.tickets(projectId, version);
    }
    // A new version, or a write that didn't bump it (outside the app): read what changed. The
    // second shows within the cache's max age, as ADR-0126 promises.
    if (snap.version !== version || this.now() - snap.refreshedAt >= PROJECT_CACHE_MAX_AGE_MS) {
      // Read while empty (a new project before its first ticket): no newest change to read
      // since, so read in full; an empty date here threw "Invalid time value" on every poll.
      if (snap.newest === "")
        return (await this.readAllOnce(projectId, version, "snapshot empty")).sorted;
      const since = new Date(Date.parse(snap.newest) - SNAPSHOT_OVERLAP_MS).toISOString();
      const changed = await this.tracker.listTicketsChangedSince(projectId, since);
      for (const t of changed) snap.byId.set(t.id, t);
      snap.newest = newestOf(changed, snap.newest);
      snap.version = version;
      snap.refreshedAt = this.now();
      snap.sorted = sortByRank(snap.byId);
      if (changed.length && this.now() - snap.savedAt >= SNAPSHOT_SAVE_MS) {
        await this.save(projectId, snap);
      }
    }
    return this.keep(projectId, snap).sorted;
  }

  /** One full read per project at a time; callers that ask while it runs share its result. */
  private readAllOnce(projectId: string, version: number, why: string | null): Promise<Snapshot> {
    const running = this.loading.get(projectId);
    if (running) return running;
    // Cold (nothing held here): the stored snapshot first, else every ticket.
    const read = async () =>
      (why === null ? await this.readStored(projectId) : null) ??
      (await this.readAll(projectId, version, why));
    const load = read()
      .then((snap) => this.keep(projectId, snap))
      .finally(() => this.loading.delete(projectId));
    this.loading.set(projectId, load);
    return load;
  }

  private async readAll(projectId: string, version: number, why: string | null): Promise<Snapshot> {
    const all = await this.tracker.listTickets(projectId);
    // AI-709: the costliest read there is, so the log says when and why it ran.
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "project tickets read in full",
        component: "ticket-snapshots",
        projectId,
        tickets: all.length,
        reason: why ?? "first read on this instance, or dropped past the project cap",
      }),
    );
    const byId = new Map(all.map((t) => [t.id, t]));
    const at = this.now();
    const snap: Snapshot = {
      byId,
      newest: newestOf(all, ""),
      version,
      loadedAt: at,
      refreshedAt: at,
      sorted: all,
      savedAt: 0,
    };
    await this.save(projectId, snap);
    return snap;
  }

  /**
   * The stored snapshot, when its full read is under `SNAPSHOT_FULL_READ_MS` old, as a snapshot
   * at no version: the caller then reads the tickets changed since its newest, as for any new
   * version. Null (read every ticket instead) when none is stored or the store fails.
   */
  private async readStored(projectId: string): Promise<Snapshot | null> {
    if (!this.stored) return null;
    try {
      const record = await this.stored.get(projectId);
      if (!record) return null;
      const fullReadAt = Date.parse(record.fullReadAt);
      if (this.now() - fullReadAt >= SNAPSHOT_FULL_READ_MS) return null;
      const byId = new Map(record.tickets.map((t) => [t.id, t]));
      console.log(
        JSON.stringify({
          severity: "INFO",
          message: "project tickets loaded from the stored snapshot",
          component: "ticket-snapshots",
          projectId,
          tickets: byId.size,
          savedAt: record.savedAt,
        }),
      );
      return {
        byId,
        newest: record.newest,
        version: STORED_VERSION,
        // The six-hour bound runs from the stored full read, not from this instance's start.
        loadedAt: fullReadAt,
        refreshedAt: 0,
        sorted: sortByRank(byId),
        savedAt: Date.parse(record.savedAt),
      };
    } catch (err) {
      log("WARNING", "stored ticket snapshot not read; reading every ticket", projectId, err);
      return null;
    }
  }

  /** Stores the snapshot; a failure only costs the next new instance a full read. */
  private async save(projectId: string, snap: Snapshot): Promise<void> {
    if (!this.stored) return;
    const at = this.now();
    try {
      await this.stored.put({
        projectId,
        tickets: snap.sorted,
        newest: snap.newest,
        fullReadAt: new Date(snap.loadedAt).toISOString(),
        savedAt: new Date(at).toISOString(),
      });
      snap.savedAt = at;
    } catch (err) {
      // Not retried before the next save time: a snapshot too big to store would fail each time.
      snap.savedAt = at;
      log("WARNING", "ticket snapshot not stored; new instances read every ticket", projectId, err);
    }
  }

  private keep(projectId: string, snap: Snapshot): Snapshot {
    this.projects.delete(projectId);
    this.projects.set(projectId, snap);
    if (this.projects.size > SNAPSHOT_MAX_PROJECTS) {
      this.projects.delete(this.projects.keys().next().value!);
    }
    return snap;
  }
}

function log(severity: string, message: string, projectId: string, err: unknown): void {
  console.log(
    JSON.stringify({
      severity,
      message,
      component: "ticket-snapshots",
      projectId,
      error: String(err).slice(0, 300),
    }),
  );
}

function newestOf(tickets: Ticket[], from: string): string {
  return tickets.reduce((n, t) => (t.updatedAt > n ? t.updatedAt : n), from);
}

function sortByRank(byId: Map<string, Ticket>): Ticket[] {
  return [...byId.values()].sort((a, b) => compareRanks(a.rank, b.rank));
}

/** Whether `ticket` passes `filter`, as `WorkTracker.listTickets` filters. */
export function matchesTicketFilter(ticket: Ticket, filter: TicketFilter): boolean {
  return (
    (filter.stage === undefined || ticket.stage === filter.stage) &&
    (filter.needsAttention === undefined || ticket.needsAttention === filter.needsAttention) &&
    (filter.archived === undefined || ticket.archived === filter.archived) &&
    (!filter.upNext || (ticket.stage === "backlog" && ticket.upNextRank != null)) &&
    (filter.parentId === undefined || ticket.parentId === filter.parentId) &&
    (filter.milestoneId === undefined || ticket.milestoneId === filter.milestoneId)
  );
}

/**
 * A project's tickets for the readers that need all of them (AI-318: dashboard, digest, epic
 * status, What's new, milestone map): with versions and snapshots, one version read plus the
 * tickets changed since the last call; without them, or when the version read fails, a full read.
 */
export class ProjectTickets {
  constructor(
    private readonly tracker: Pick<WorkTracker, "listTickets">,
    private readonly versions: Pick<ProjectVersions, "get"> | null = null,
    private readonly snapshots: TicketSnapshots | null = null,
  ) {}

  /**
   * Whether a list costs no full read (AI-1040): the snapshot is held here already, or the
   * stored one was loaded now. False without versions and snapshots, or with none stored.
   */
  async held(projectId: string): Promise<boolean> {
    if (!this.versions || !this.snapshots) return false;
    return this.snapshots.hold(projectId);
  }

  /** Every ticket of the project (archived too), sorted by rank, as `listTickets` returns them. */
  async list(projectId: string): Promise<Ticket[]> {
    if (!this.versions || !this.snapshots) return this.tracker.listTickets(projectId);
    let version: number;
    try {
      version = await this.versions.get(projectId);
    } catch (err) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "project version read failed; reading every ticket",
          component: "project-tickets",
          projectId,
          error: String(err),
        }),
      );
      return this.tracker.listTickets(projectId);
    }
    return this.snapshots.tickets(projectId, version);
  }
}

/**
 * `tracker` with full ticket lists served from the shared snapshot (AI-813): about 20 readers
 * (run reports, deploy checks, next actions, night launches, epic and plan checks...) listed every
 * ticket of a project straight from Firestore, about 780 documents for AI, many times an hour.
 * A full list (no filter, or only `archived: false`) now costs one version read plus the changes.
 * A list filtered only by attention comes from the snapshot too (AI-949): the store has no index
 * for it and read every ticket to filter in memory, about 930 documents per Autopilot pass.
 * An Up next list comes from the snapshot when it is already loaded here (AI-957) or a stored one
 * loads (AI-1040): the refine dispatcher listed Up next (about 180 documents for AI) on every
 * dispatch event; with no stored snapshot the narrow query is cheaper than reading every ticket.
 * A list filtered by stage, parent, milestone or a queued start stays a narrow Firestore query.
 * Every caller gets its own array (the tickets are shared, read-only by contract). Other calls
 * pass through.
 */
export function listFromSnapshots<T extends WorkTracker>(
  tracker: T,
  tickets: Pick<ProjectTickets, "list"> & Partial<Pick<ProjectTickets, "held">>,
): T {
  const listTickets = async (projectId: string, filter: TicketFilter = {}): Promise<Ticket[]> => {
    const fromSnapshot =
      isFullList(filter) ||
      (filter.upNext === true &&
        isFullList({ ...filter, upNext: undefined }) &&
        (await tickets.held?.(projectId)) === true);
    if (!fromSnapshot) return tracker.listTickets(projectId, filter);
    const all = await tickets.list(projectId);
    return all.filter((t) => matchesTicketFilter(t, filter));
  };
  return new Proxy(tracker, {
    get(t, prop, receiver) {
      if (prop === "listTickets") return listTickets;
      const value: unknown = Reflect.get(t, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(t) : value;
    },
  });
}

/**
 * No filter but `archived: false` and `needsAttention` (AI-949), the filters the store applies in
 * memory after reading every ticket. A key set to undefined is no filter: callers spread fields.
 */
export function isFullList(filter: TicketFilter): boolean {
  return Object.entries(filter as Record<string, unknown>).every(
    ([key, value]) =>
      value === undefined ||
      (key === "archived" && value === false) ||
      (key === "needsAttention" && typeof value === "boolean"),
  );
}
