import type {
  FoundStall,
  Project,
  RunStore,
  StallStore,
  Ticket,
  WatchdogQueue,
  WorkTracker,
} from "@andy/contracts";
import { rotated } from "./open-pr-pass";
import type { StallRepair } from "./stall-repair";
import { movingWithoutReads, stallOf, withChains } from "./stalls";

/**
 * The hourly stall check (AI-987): for each project, finds open tickets and PRs nothing is moving
 * (`stalls.ts`) and records them, one record per stall, so the dashboard and the daily digest can
 * count the open ones. Report-only: it starts, re-queues and flags nothing.
 *
 * Reads per project: its tickets and its running or queued agent tasks (one read each), then one
 * agent-task read per open ticket that is idle with nothing running, at most
 * `STALL_CHECK_MAX_TICKETS` (ADR-0191), and one linked-PR read per stall found (AI-1327). At the cap it stops reading, logs it, and keeps what it
 * found; a stall it didn't reach stays as recorded. The idle tickets are ordered least recently
 * changed first, and the window of them it reads moves by the cap each hour (wrapping), so idle
 * tickets that aren't stalls (a PR waiting for Andy's merge) can't hold the cap and every idle
 * ticket is judged within a few hours. When any read fails it logs the failure and records
 * nothing, so the stalls recorded before stay unchanged. AI-988: once a project's stalls are
 * recorded, the stall repair (`stall-repair.ts`) acts on them.
 *
 * One check over all projects stops starting projects after `STALL_CHECK_BUDGET_MS`, well under
 * the 60 s request limit; the projects start at an offset that moves each hour, so a check that is
 * always cut short still reaches each project. A project it didn't reach keeps its stalls as
 * recorded.
 *
 * Automatic everywhere, like the open PR pass (`open-pr-pass.ts`): the control plane queues the
 * next check on its watchdog queue at boot and before every check, so managed projects get it
 * with no file of their own. A paused project, or one with builds off, is held on purpose: its
 * open stalls close.
 */

/** Tickets whose agent tasks one project's check reads (ADR-0191). */
export const STALL_CHECK_MAX_TICKETS = 30;
/**
 * Wall-clock time one check over all projects may spend before it starts no more projects, well
 * under the 60 s request (and queue dispatch) limit.
 */
export const STALL_CHECK_BUDGET_MS = 40_000;
/** Minutes between checks. */
export const STALL_CHECK_MINUTES = 60;
/**
 * Minutes past the hour the check runs, so it doesn't share its minute with the open PR pass
 * (on the hour) and sees what that pass started.
 */
export const STALL_CHECK_OFFSET_MINUTES = 30;

export interface StallCheckDeps {
  tracker: Pick<WorkTracker, "listProjects" | "listTickets" | "getLatestPullRequest">;
  runs: Pick<RunStore, "listActive" | "listForTicket">;
  stalls: Pick<StallStore, "record">;
  /**
   * When a dated wait lets agent work resume on its own (GitHub's API limit or the quota
   * resetting), or null when there is none.
   */
  resumesAt(): Promise<string | null>;
  queue: Pick<WatchdogQueue, "scheduleCheck"> | null;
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

/** The next check time: `STALL_CHECK_OFFSET_MINUTES` past the next hour after `now`. */
export function nextStallCheckAt(now: Date): string {
  const step = STALL_CHECK_MINUTES * 60_000;
  const offset = STALL_CHECK_OFFSET_MINUTES * 60_000;
  return new Date((Math.floor((now.getTime() - offset) / step) + 1) * step + offset).toISOString();
}

export class StallCheck {
  constructor(private readonly deps: StallCheckDeps) {}

  /** Queues the next check (idempotent per check time). Never throws. */
  async scheduleNext(): Promise<string | null> {
    if (!this.deps.queue) return null;
    // A minute ahead, so a delivery a moment early never re-queues its own slot.
    const at = nextStallCheckAt(new Date(this.deps.now().getTime() + 60_000));
    try {
      await this.deps.queue.scheduleCheck({ kind: "stall_check", at });
      return at;
    } catch (err) {
      log("ERROR", "next stall check not queued", { at, error: errorText(err) });
      return null;
    }
  }

  /** One check over every project. Never throws. */
  async pass(): Promise<StallCheckResult[]> {
    let projects: Project[];
    try {
      projects = await this.deps.tracker.listProjects();
    } catch (err) {
      log("ERROR", "stall check couldn't list projects", { error: errorText(err) });
      return [];
    }
    let resumesAt: string | null = null;
    try {
      resumesAt = await this.deps.resumesAt();
    } catch (err) {
      // Unknown is no wait: a stall found during one is closed by the next check after it.
      log("WARNING", "stall check couldn't read dated waits", { error: errorText(err) });
    }
    const out: StallCheckResult[] = [];
    const startedAt = this.deps.now().getTime();
    for (const project of rotated(projects, this.hour())) {
      if (this.deps.now().getTime() - startedAt >= STALL_CHECK_BUDGET_MS) {
        log("WARNING", "stall check out of time", {
          reached: out.length,
          projects: projects.length,
        });
        break;
      }
      out.push(await this.project(project, resumesAt));
    }
    return out;
  }

  /** The hour's rotation offset: moves by one each hourly check. */
  private hour(): number {
    return Math.floor(this.deps.now().getTime() / (STALL_CHECK_MINUTES * 60_000));
  }

  /** One project's check. Never throws. */
  async project(project: Project, resumesAt: string | null): Promise<StallCheckResult> {
    const now = this.deps.now();
    const result: StallCheckResult = { projectId: project.id, stalls: null, capped: false };
    let found: FoundStall[] = [];
    let unjudged: string[] = [];
    if (!project.paused && project.buildEnabled) {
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
    if (this.deps.repair) await this.deps.repair.project(project);
    log("INFO", "stall check", {
      projectId: project.id,
      stalls: found.map((s) => s.ticketKey),
      blocked: found.reduce((n, s) => n + s.blocked.length, 0),
      capped: result.capped,
    });
    return result;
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
      judged.map(async (t: Ticket) => {
        const runs = await this.deps.runs.listForTicket(project.id, t.id);
        if (!stallOf(t, runs, now)) return null;
        // AI-1327: a session PR has no agent task, so read the PR the ticket links (one narrow
        // read, only for a ticket that is a stall).
        const linked = await this.deps.tracker.getLatestPullRequest(project.id, t.id);
        return stallOf(t, runs, now, linked?.state === "open" ? linked.number : null);
      }),
    );
    const found = stalls.filter((s): s is FoundStall => s !== null);
    return { found: withChains(found, tickets), unjudged };
  }
}
