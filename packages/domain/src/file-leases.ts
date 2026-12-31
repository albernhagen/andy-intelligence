import {
  FILE_LEASES_MAX,
  RUN_TOUCHES_MAX,
  WorkTrackerError,
  isTouchPath,
  type FileLease,
  type FileLeaseStore,
  type WorkTracker,
} from "@andy/contracts";
import { isSharedDoc, knownTouches, overlaps } from "./dispatch-conflicts";

/**
 * File leases (AI-847, ADR-0307). A ticket whose build starts takes a lease on its `touches`;
 * a lease another ticket holds on an overlapping path (one a prefix of the other, or any glob
 * match: the dispatcher's `overlaps`, ADR-0080) refuses it. Empty touches lease the whole repo.
 * Released when the ticket's PR merges or closes, its build task fails, or its PR's fix tasks and
 * fresh build are spent (AI-1063, `fix-cap-flag.ts`).
 *
 * Taking a lease is a compare-and-set on the project's one record, so two schedulers (API
 * instances) can't both take overlapping leases: the second write fails, re-reads, and sees the
 * first lease.
 */

/** A lease older than this has expired: a lost release can't hold paths for good (it only delays). */
export const FILE_LEASE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

/** Compare-and-set tries before giving up; each loses only to another write that landed. */
const MAX_TRIES = 5;

export interface LeaseHolder {
  ticketId: string;
  ticketKey: string;
  /** The run's touches; empty: the whole repo. */
  paths: readonly string[];
}

export type FileLeaseOutcome =
  /** `renewed`: the ticket already held a live lease, which this call only refreshed. */
  | { taken: true; lease: FileLease; renewed: boolean }
  | { taken: false; heldBy: FileLease | null; reason: string };

/** How a lease's paths read to Andy: the first few, or the whole repo. */
export function leasedPaths(paths: readonly string[]): string {
  if (paths.length === 0) return "the whole repo";
  // Paths are agent-written text shown in a system comment: code spans, no backticks inside.
  const shown = paths
    .slice(0, 3)
    .map((p) => `\`${p.replace(/`/g, "")}\``)
    .join(", ");
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
}

/** Why a lease was refused, naming the ticket that holds the overlapping one. */
export function overlapReason(holder: LeaseHolder, held: FileLease): string {
  return `${held.ticketKey} holds a file lease on ${leasedPaths(held.paths)}, which overlaps ${leasedPaths(holder.paths)}`;
}

/** Whether a lease's paths can block another ticket: only known paths do (AI-1002). */
export function leaseBlocks(lease: Pick<FileLease, "paths">): boolean {
  return knownTouches(lease.paths);
}

/**
 * The first lease (oldest first) another ticket holds that overlaps the ticket's touches, when
 * both name known paths; null for a ticket with unknown touches (AI-1002, ADR-0335).
 */
export function blockingLease(
  ticket: { id: string; touches: readonly string[] },
  leases: readonly FileLease[],
): FileLease | null {
  if (!knownTouches(ticket.touches)) return null;
  return (
    leases.find(
      (l) => l.ticketId !== ticket.id && leaseBlocks(l) && overlaps(ticket.touches, l.paths),
    ) ?? null
  );
}

/** Ticket keys a Needs-you row names as waiting behind a lease; the rest are counted. */
const BEHIND_NAMED = 5;

/**
 * AI-1391: how many Ready tickets the ticket's lease holds back, and which, as a sentence with a
 * leading space for its Needs-you row; "" when none (or the read failed, logged). `released`:
 * the lease is dropped as the row is written, so they waited until now.
 */
export async function behindLeaseWords(
  tracker: Pick<WorkTracker, "listTickets">,
  leases: Pick<FileLeases, "held">,
  ticket: { projectId: string; id: string },
  released = false,
): Promise<string> {
  try {
    const lease = (await leases.held(ticket.projectId)).find((l) => l.ticketId === ticket.id);
    if (!lease) return "";
    const ready = await tracker.listTickets(ticket.projectId, { stage: "ready" });
    const keys = ready.filter((t) => !t.archived && blockingLease(t, [lease])).map((t) => t.key);
    if (keys.length === 0) return "";
    const more = keys.length - BEHIND_NAMED;
    const named = `${keys.slice(0, BEHIND_NAMED).join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
    const count = keys.length === 1 ? "1 ticket" : `${keys.length} tickets`;
    const wait = released ? "waited" : keys.length === 1 ? "waits" : "wait";
    return ` ${count} ${wait} on its files${released ? " (released now)" : ""}: ${named}.`;
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "tickets behind a file lease unread",
        component: "file-leases",
        ticketId: ticket.id,
        error: String(err),
      }),
    );
    return "";
  }
}

/**
 * True when the ticket can't take a new lease because the project already holds
 * `FILE_LEASES_MAX` for other tickets. A ticket renewing its own lease is never at the cap.
 */
export function atLeaseCap(ticketId: string, leases: readonly FileLease[]): boolean {
  if (leases.some((l) => l.ticketId === ticketId)) return false;
  return leases.length >= FILE_LEASES_MAX;
}

/**
 * AI-1168: the lease paths for an open PR's changed files, or null to keep the lease as it is.
 * Shared doc folders never conflict (`isSharedDoc`), so they are left out unless nothing else
 * changed. Null when no path is left, one isn't a plain touch path (it would make the lease
 * unknown, which blocks nothing), or there are more than a lease holds.
 */
export function changedFileLease(changed: readonly string[]): string[] | null {
  const all = [...new Set(changed)].sort();
  const code = all.filter((p) => !isSharedDoc(p.toLowerCase()));
  const paths = code.length > 0 ? code : all;
  if (paths.length === 0 || paths.length > RUN_TOUCHES_MAX) return null;
  return paths.every(isTouchPath) ? paths : null;
}

export class FileLeases {
  constructor(
    private readonly store: FileLeaseStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private live(leases: readonly FileLease[]): FileLease[] {
    const since = this.now().getTime() - FILE_LEASE_MAX_AGE_MS;
    return leases.filter((l) => Date.parse(l.takenAt) > since);
  }

  /** The project's live leases, oldest first. */
  async held(projectId: string): Promise<FileLease[]> {
    return this.live((await this.store.get(projectId)).leases);
  }

  /**
   * Takes (or renews) the ticket's lease, or refuses it when another ticket's lease overlaps or
   * the project holds `FILE_LEASES_MAX`. Throws only when the store fails or keeps changing.
   */
  async acquire(projectId: string, holder: LeaseHolder): Promise<FileLeaseOutcome> {
    for (let tries = 1; ; tries++) {
      const state = await this.store.get(projectId);
      const live = this.live(state.leases);
      const others = live.filter((l) => l.ticketId !== holder.ticketId);
      const renewed = others.length < live.length;
      const heldBy = blockingLease({ id: holder.ticketId, touches: holder.paths }, others);
      if (heldBy) return { taken: false, heldBy, reason: overlapReason(holder, heldBy) };
      if (others.length >= FILE_LEASES_MAX) {
        return {
          taken: false,
          heldBy: null,
          reason: `the project holds ${FILE_LEASES_MAX} file leases, the most it may`,
        };
      }
      const lease: FileLease = {
        ticketId: holder.ticketId,
        ticketKey: holder.ticketKey,
        paths: [...holder.paths],
        takenAt: this.now().toISOString(),
      };
      try {
        await this.store.put({ ...state, leases: [...others, lease] }, state.version);
        return { taken: true, lease, renewed };
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict") || tries >= MAX_TRIES) {
          throw err;
        }
      }
    }
  }

  /**
   * AI-1168: an open PR's lease covers only the files the PR changed (`changedFileLease`), so a
   * finished PR waiting for its merge holds back only builds that edit those files. Applies only
   * to a live lease that blocks (known paths) and keeps its `takenAt`; never takes a new lease.
   * True when the paths changed.
   */
  async narrow(projectId: string, ticketId: string, changed: readonly string[]): Promise<boolean> {
    const paths = changedFileLease(changed);
    if (!paths) return false;
    for (let tries = 1; ; tries++) {
      const state = await this.store.get(projectId);
      const live = this.live(state.leases);
      const held = live.find((l) => l.ticketId === ticketId);
      if (!held || !leaseBlocks(held) || held.paths.join("\n") === paths.join("\n")) return false;
      const leases = live.map((l) => (l === held ? { ...l, paths } : l));
      try {
        await this.store.put({ ...state, leases }, state.version);
        return true;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict") || tries >= MAX_TRIES) {
          throw err;
        }
      }
    }
  }

  /** Drops the ticket's lease (and expired ones); true when the ticket held one. */
  async release(projectId: string, ticketId: string): Promise<boolean> {
    return (await this.drop(projectId, ticketId)) !== null;
  }

  /** `release`, returning the dropped lease (for its paths), or null when the ticket held none. */
  async drop(projectId: string, ticketId: string): Promise<FileLease | null> {
    for (let tries = 1; ; tries++) {
      const state = await this.store.get(projectId);
      const held = state.leases.find((l) => l.ticketId === ticketId);
      if (!held) return null;
      const leases = this.live(state.leases).filter((l) => l.ticketId !== ticketId);
      try {
        await this.store.put({ ...state, leases }, state.version);
        return held;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict") || tries >= MAX_TRIES) {
          throw err;
        }
      }
    }
  }
}
