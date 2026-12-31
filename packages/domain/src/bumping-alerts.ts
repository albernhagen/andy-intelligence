import type {
  DependencyAlertGroup,
  DependencyAlerts,
  DependencyBump,
  DependencyBumpLedger,
  Project,
  Stage,
  Ticket,
  WorkTracker,
} from "@andy/contracts";
import { checkDorToBuild } from "./dor";
import { readySkip } from "./next-up";
import { isDispatchable } from "./worker";

/**
 * Security alerts whose own bump is moving (AI-1460, Andy's pick Dec 31): the platform is fixing
 * them, so Needs-you, its counts and the digest leave them out. Everything else stays: a group
 * shows again when its bump ticket is flagged, closes with the alerts still open, takes over
 * `BUMP_MOVES_MS`, won't be built on its own (`isMoving`), or no longer fixes every alert in the
 * group. GitHub always lists them all.
 */

/** How long an open bump may take before its alerts show again. */
export const BUMP_MOVES_MS = 48 * 60 * 60_000;
/** One project's answer is reused this long per instance. */
const TTL_MS = 60_000;

type Reader = { read(projectId?: string): Promise<DependencyAlerts> };

/** Whether the bump, if it lands, still clears the whole group, and hasn't taken too long. */
const fixesNow = (b: DependencyBump, g: DependencyAlertGroup, at: number) =>
  g.fixesAll && b.fixVersion === g.fixVersion && at - Date.parse(b.at) < BUMP_MOVES_MS;

const WORKED: ReadonlySet<Stage> = new Set(["in_progress", "ready_for_review", "verifying"]);

/**
 * Whether the platform itself works the ticket: an agent's, not flagged, and already past Ready,
 * queued, or in a lane the project takes work from on its own (Ready with auto-build on, Up next
 * with auto-refine too) and nothing holds it there: the dispatcher's own filter passes, and no
 * blocker, epic or milestone could make it wait. Ideas, or a ticket Andy or a session builds,
 * waits for a person.
 */
function isMoving(t: Ticket, project: Project): boolean {
  if (t.archived || t.needsAttention || !isDispatchable(t, project)) return false;
  if (WORKED.has(t.stage) || t.queuedStep !== null) return true;
  if (!project.autoBuild || readySkip(t, [], project) !== null) return false;
  if (t.blockedBy.length > 0 || t.parentId || t.milestoneId) return false;
  if (t.stage === "ready") return checkDorToBuild(t, 0).met;
  return t.stage === "backlog" && t.upNextRank !== null && project.autoRefine;
}

export class BumpingAlerts {
  private readonly cache = new Map<string, { at: number; key: string; ids: Set<string> }>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "getTicket">,
    private readonly ledger: Pick<DependencyBumpLedger, "get">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** `source` without the alerts a moving bump fixes. */
  leftOutOf(source: Reader): Reader {
    return { read: async (projectId) => this.needAndy(await source.read(projectId)) };
  }

  private async needAndy(alerts: DependencyAlerts): Promise<DependencyAlerts> {
    const projects = [...new Set(alerts.groups.map((g) => g.projectId))];
    const moving = new Set<string>();
    await Promise.all(
      projects.map(async (id) => {
        const groups = alerts.groups.filter((g) => g.projectId === id);
        for (const gid of await this.movingIn(id, groups)) moving.add(gid);
      }),
    );
    if (moving.size === 0) return alerts;
    const hidden = alerts.groups.filter((g) => moving.has(g.id));
    return {
      ...alerts,
      groups: alerts.groups.filter((g) => !moving.has(g.id)),
      alerts: alerts.alerts.filter(
        (a) =>
          !hidden.some(
            (g) =>
              g.projectId === a.projectId &&
              g.repo === a.repo &&
              (g.source === "image-scan") === (a.source === "image-scan") &&
              g.ecosystem === a.ecosystem &&
              g.packageName === a.packageName,
          ),
      ),
    };
  }

  /** The groups a moving bump fixes. A failed read hides nothing. */
  private async movingIn(
    projectId: string,
    groups: readonly DependencyAlertGroup[],
  ): Promise<ReadonlySet<string>> {
    // The bump is in the key, so one that just started hides its row at once.
    const key = groups
      .map((g) => `${g.id}@${g.fixVersion ?? ""}@${g.fixesAll}@${g.bump?.ticketKey ?? ""}`)
      .join("|");
    const at = this.now().getTime();
    const hit = this.cache.get(projectId);
    if (hit && hit.key === key && at - hit.at < TTL_MS) return hit.ids;
    const ids = new Set<string>();
    try {
      // Paused or with builds off, no bump moves.
      const project = await this.tracker.getProject(projectId);
      if (!project?.buildEnabled || project.paused) return ids;
      const state = await this.ledger.get(projectId);
      for (const g of groups) {
        const bump = state?.bumps.findLast((b) => b.groupId === g.id);
        if (!bump?.ticketId || !fixesNow(bump, g, at)) continue;
        const ticket = await this.tracker.getTicket(projectId, bump.ticketId);
        if (ticket && isMoving(ticket, project)) ids.add(g.id);
      }
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "security bumps unread: every alert shows",
          component: "bumping-alerts",
          projectId,
          error: String(err),
        }),
      );
      return new Set();
    }
    this.cache.set(projectId, { at, key, ids });
    return ids;
  }
}
