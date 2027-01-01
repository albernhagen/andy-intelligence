import type {
  CriticalBlocker,
  QuotaStatus,
  Stall,
  StallStore,
  WaitingMerge,
  WorkTracker,
} from "@andy/contracts";
import { criticalBlockers, isStuckPrStall, type MergeHoldReader } from "@andy/domain";
import { checksUrlOf } from "./next-actions";

/**
 * Halting blockers with no row of their own (AI-901, ADR-0299): repos held for a red default
 * branch past the cap, quota at the pause level, GitHub's limit, and (AI-1066) stopped projects
 * whose stalled PRs the repair ladder couldn't move. Read for the inbox (`GET /api/needs-you`),
 * MCP `list_needs_me` and `status`, the daily digest and the at-once email, from one rule
 * (`criticalBlockers`). Reads: the project list, one merge queue record per repo (≤20 a project,
 * `MAX_HOLD_REPOS`), each project's open stall records (one read, at most `STALL_OPEN_READ_MAX`)
 * and the quota's latest readings; only a project with such a stall adds the reads that say whether
 * it still moves (`moved`, AI-1460). A failed read leaves only its part out.
 */
export class CriticalBlockersReader {
  constructor(
    private readonly tracker: Pick<WorkTracker, "listProjects">,
    private readonly holds: Pick<MergeHoldReader, "forRepos"> | null,
    /** Judged where work stops everywhere (AI-1497); resolves null when quota blocks nothing. */
    private readonly quota: { status(): Promise<QuotaStatus | null> } | null,
    /** AI-917: when GitHub's API limit for the App lets calls resume; null while not limited. */
    private readonly gitHubLimitedUntil: () => Date | null = () => null,
    /**
     * AI-1066: open stall records, for the project stalled row; null: none read. AI-1460: `moved`,
     * whether the project started or merged anything in 24 hours (one that did hasn't stalled).
     */
    private readonly stalls:
      | (Pick<StallStore, "listOpen"> & { moved?: (projectId: string) => Promise<boolean> })
      | null = null,
  ) {}

  /**
   * The blockers in projects the viewer can read (quota is every project's: shown whenever any
   * is readable). `merges`: the PRs waiting for Andy's merge already read, so a held repo whose
   * fix PR waits is that PR's row; `projectId` keeps one project's (and the global quota).
   */
  async read(
    canRead: (projectId: string) => Promise<boolean>,
    merges: readonly Pick<WaitingMerge, "ticketTitle" | "prUrl" | "state">[],
    projectId?: string,
  ): Promise<CriticalBlocker[]> {
    return (await this.readWithStatus(canRead, merges, projectId)).rows;
  }

  /**
   * As `read`, and whether a part failed (`partial`): the at-once email then keeps what it
   * already sent as sent, so a read that fails once doesn't email the same row again.
   */
  async readWithStatus(
    canRead: (projectId: string) => Promise<boolean>,
    merges: readonly Pick<WaitingMerge, "ticketTitle" | "prUrl" | "state">[],
    projectId?: string,
  ): Promise<{ rows: CriticalBlocker[]; partial: boolean }> {
    const all = (await this.tracker.listProjects()).filter((p) => !projectId || p.id === projectId);
    const readable = await Promise.all(all.map((p) => canRead(p.id)));
    const projects = all.filter((_, i) => readable[i]);
    if (projects.length === 0) return { rows: [], partial: false };
    let partial = false;
    const [holds, quota, stalls] = await Promise.all([
      Promise.all(
        projects.map(async (p) => {
          if (!this.holds || p.repos.length === 0) return [];
          const held = await this.holds.forRepos(p.repos).catch((err: unknown) => {
            failed("merge holds", err, p.id);
            partial = true;
            return [];
          });
          return held.map((hold) => ({
            projectId: p.id,
            hold,
            checksUrl: checksUrlOf(hold.repo, hold.sha),
          }));
        }),
      ),
      this.quota
        ? this.quota.status().catch((err: unknown) => {
            failed("quota", err);
            partial = true;
            return null;
          })
        : null,
      Promise.all(
        projects.map(async (p): Promise<Stall[]> => {
          if (!this.stalls) return [];
          try {
            const open = await this.stalls.listOpen(p.id);
            return open.some(isStuckPrStall) && !(await this.stalls.moved?.(p.id)) ? open : [];
          } catch (err) {
            failed("stalls", err, p.id);
            partial = true;
            return [];
          }
        }),
      ),
    ]);
    const limited = this.gitHubLimitedUntil();
    return {
      rows: criticalBlockers({
        holds: holds.flat(),
        merges,
        quota,
        gitHubLimitedUntil: limited?.toISOString() ?? null,
        stalls: stalls.flat(),
      }),
      partial,
    };
  }
}

function failed(what: string, err: unknown, projectId?: string) {
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message: `critical blockers: ${what} read failed`,
      component: "critical-blockers",
      projectId,
      error: String(err),
    }),
  );
}
