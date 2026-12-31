import type {
  FoundStall,
  Project,
  RunStore,
  StallStore,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { rotated } from "./open-pr-pass";
import type { StallRepair } from "./stall-repair";
import { movingWithoutReads, stallOf, withChains } from "./stalls";

/**
 * The hourly stall check (AI-987) of one project: finds open tickets and PRs nothing is moving
 * (`stalls.ts`) and records them, one record per stall, so the dashboard and the daily digest can
 * count the open ones. Report-only: it starts, re-queues and flags nothing.
 *
 * Reads per project: its tickets and its running or queued agent tasks (one read each), then one
 * agent-task read per open ticket that is idle with nothing running, at most
 * `STALL_CHECK_MAX_TICKETS` (ADR-0191). At the cap it stops reading, logs it, and keeps what it
 * found; a stall it didn't reach stays as recorded. The idle tickets are ordered least recently
 * changed first, and the window of them it reads moves by the cap each hour (wrapping), so idle
 * tickets that aren't stalls (a PR waiting for Andy's merge) can't hold the cap and every idle
 * ticket is judged within a few hours. When any read fails it logs the failure and records
 * nothing, so the stalls recorded before stay unchanged. AI-988: once a project's stalls are
 * recorded, the stall repair (`stall-repair.ts`) acts on them.
 *
 * AI-1512: it runs per project, after the open PR pass in that project's hourly repair task
 * (`repair-pass.ts`), so it sees the tasks that pass started and no project shares its time limit
 * with another. A paused project, or one with builds off, is held on purpose: its open stalls
 * close.
 */

/** Tickets whose agent tasks one project's check reads (ADR-0191). */
export const STALL_CHECK_MAX_TICKETS = 30;

export interface StallCheckDeps {
  tracker: Pick<WorkTracker, "listTickets">;
  runs: Pick<RunStore, "listActive" | "listForTicket">;
  stalls: Pick<StallStore, "record">;
  /**
   * When a dated wait lets the project's agent work resume on its own (GitHub's API limit, or
   * the quota resetting while the project is at its own pause level, AI-1497), or null when there
   * is none.
   */
  resumesAt(projectId: string): Promise<string | null>;
  /** AI-988: acts on each project's open stalls after they are recorded; absent: report only. */
  repair?: Pick<StallRepair, "project"> | null;
  now: () => Date;
}

export interface StallCheckResult {
  projectId: string;
  /** Stalls recorded open; null when a read failed and nothing was recorded. */
  stalls: number | null;
  /** The read cap stopped the check before every idle ticket was judged. */
  capped: boolean;
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "stall-check", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

export class StallCheck {
  constructor(private readonly deps: StallCheckDeps) {}

  /** The hour's rotation offset: moves by one each hourly check. */
  private hour(): number {
    return Math.floor(this.deps.now().getTime() / 3_600_000);
  }

  /**
   * One project's check. `mayRepair`: false once the caller is out of time, so the stall repair
   * starts on no more stalls; they are still found and recorded. Never throws.
   */
  async project(project: Project, mayRepair?: () => boolean): Promise<StallCheckResult> {
    const now = this.deps.now();
    const result: StallCheckResult = { projectId: project.id, stalls: null, capped: false };
    let found: FoundStall[] = [];
    let unjudged: string[] = [];
    if (!project.paused && project.buildEnabled) {
      const resumesAt = await this.datedWait(project.id);
      try {
        ({ found, unjudged } = await this.find(project, resumesAt, now));
      } catch (err) {
        log("ERROR", "stall check read failed; stalls left as recorded", {
          projectId: project.id,
          error: errorText(err),
        });
        return result;
      }
    }
    try {
      await this.deps.stalls.record(project.id, found, unjudged, now.toISOString());
    } catch (err) {
      log("ERROR", "stall check couldn't record stalls", {
        projectId: project.id,
        error: errorText(err),
      });
      return result;
    }
    result.stalls = found.length;
    result.capped = unjudged.length > 0;
    // Never throws; a paused project or one with builds off gets nothing started.
    if (this.deps.repair) await this.deps.repair.project(project, mayRepair);
    log("INFO", "stall check", {
      projectId: project.id,
      stalls: found.map((s) => s.ticketKey),
      blocked: found.reduce((n, s) => n + s.blocked.length, 0),
      capped: result.capped,
    });
    return result;
  }

  /** The project's dated wait. Never throws. */
  private async datedWait(projectId: string): Promise<string | null> {
    try {
      return await this.deps.resumesAt(projectId);
    } catch (err) {
      // Unknown is no wait: a stall found during one is closed by the next check after it.
      log("WARNING", "stall check couldn't read dated waits", {
        projectId,
        error: errorText(err),
      });
      return null;
    }
  }

  /** The project's stalls, and the ids of idle tickets the read cap left unjudged. */
  private async find(
    project: Project,
    resumesAt: string | null,
    now: Date,
  ): Promise<{ found: FoundStall[]; unjudged: string[] }> {
    const [tickets, active] = await Promise.all([
      this.deps.tracker.listTickets(project.id),
      this.deps.runs.listActive(project.id),
    ]);
    const activeTickets = new Set(active.flatMap((r) => (r.ticketId ? [r.ticketId] : [])));
    const idle = tickets
      .filter((t) => movingWithoutReads(t, activeTickets, resumesAt, now) === null)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    // The window moves by the cap each hour, so idle tickets that aren't stalls never hold it.
    const order = rotated(idle, this.hour() * STALL_CHECK_MAX_TICKETS);
    const judged = order.slice(0, STALL_CHECK_MAX_TICKETS);
    const unjudged = order.slice(STALL_CHECK_MAX_TICKETS).map((t) => t.id);
    if (unjudged.length) {
      log("WARNING", "stall check capped", {
        projectId: project.id,
        cap: STALL_CHECK_MAX_TICKETS,
        unjudged: unjudged.length,
      });
    }
    const stalls = await Promise.all(
      judged.map(async (t: Ticket) =>
        stallOf(t, await this.deps.runs.listForTicket(project.id, t.id), now),
      ),
    );
    const found = stalls.filter((s): s is FoundStall => s !== null);
    return { found: withChains(found, tickets), unjudged };
  }
}
