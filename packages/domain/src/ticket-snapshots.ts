import {
  compareRanks,
  type ProjectVersions,
  type Ticket,
  type TicketFilter,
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
  ) {}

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
    }
    return this.keep(projectId, snap).sorted;
  }

  /** One full read per project at a time; callers that ask while it runs share its result. */
  private readAllOnce(projectId: string, version: number, why: string | null): Promise<Snapshot> {
    const running = this.loading.get(projectId);
    if (running) return running;
    const load = this.readAll(projectId, version, why)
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
    return { byId, newest: newestOf(all, ""), version, loadedAt: at, refreshedAt: at, sorted: all };
  }

  /** Whether this instance holds the project's tickets and won't read them all on the next call. */
  isWarm(projectId: string): boolean {
    const snap = this.projects.get(projectId);
    return !!snap && snap.newest !== "" && this.now() - snap.loadedAt < SNAPSHOT_FULL_READ_MS;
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
 * `tracker` with `listTickets` served from the shared snapshot (AI-813): about 50 readers (the
 * webhook's sweeps, run reports, deploy checks, next actions, night and refine dispatch...)
 * listed tickets straight from Firestore, each reading every ticket of the project (about 780 for
 * AI) or a stage of it. A full list now costs one version read plus the changes; a filtered one
 * too while the snapshot is warm, else it stays a narrow query rather than start a full read.
 * Same order (rank) and filters as `WorkTracker.listTickets`. Other calls pass through.
 */
export function listFromSnapshots<T extends WorkTracker>(
  tracker: T,
  tickets: Pick<ProjectTickets, "list">,
  snapshots: Pick<TicketSnapshots, "isWarm">,
): T {
  const listTickets = async (projectId: string, filter: TicketFilter = {}): Promise<Ticket[]> => {
    // A key set to undefined is no filter (callers spread optional fields).
    const filtered = Object.values(filter as Record<string, unknown>).some((v) => v !== undefined);
    if (filtered && !snapshots.isWarm(projectId)) return tracker.listTickets(projectId, filter);
    const all = await tickets.list(projectId);
    return filtered ? all.filter((t) => matchesTicketFilter(t, filter)) : all;
  };
  return new Proxy(tracker, {
    get(t, prop, receiver) {
      if (prop === "listTickets") return listTickets;
      const value: unknown = Reflect.get(t, prop, receiver);
      return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(t) : value;
    },
  });
}
