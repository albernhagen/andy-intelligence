import type { CriticalBlocker, QuotaStatus, WaitingMerge, WorkTracker } from "@andy/contracts";
import { criticalBlockers, type MergeHoldReader } from "@andy/domain";
import { checksUrlOf } from "./next-actions";

/**
 * Halting blockers with no row of their own (AI-901, ADR-0299): repos held for a red default
 * branch past the cap, and quota at the pause level. Read for the inbox (`GET /api/needs-you`),
 * MCP `list_needs_me` and `status`, the daily digest and the at-once email, from one rule
 * (`criticalBlockers`). Reads: the project list, one merge queue record per repo (≤20 a project,
 * `MAX_HOLD_REPOS`) and the quota's latest readings. A failed read leaves only its part out.
 */
export class CriticalBlockersReader {
  constructor(
    private readonly tracker: Pick<WorkTracker, "listProjects">,
    private readonly holds: Pick<MergeHoldReader, "forRepos"> | null,
    private readonly quota: { status(): Promise<QuotaStatus> } | null,
    /** AI-917: when GitHub's API limit for the App lets calls resume; null while not limited. */
    private readonly gitHubLimitedUntil: () => Date | null = () => null,
  ) {}

  /**
   * The blockers in projects the viewer can read (quota is every project's: shown whenever any
   * is readable). `merges`: the PRs waiting for Andy's merge already read, so a held repo whose
   * fix PR waits is that PR's row; `projectId` keeps one project's (and the global quota).
   */
  async read(
    canRead: (projectId: string) => Promise<boolean>,
    merges: readonly Pick<WaitingMerge, "ticketTitle" | "prUrl">[],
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
    merges: readonly Pick<WaitingMerge, "ticketTitle" | "prUrl">[],
    projectId?: string,
  ): Promise<{ rows: CriticalBlocker[]; partial: boolean }> {
    const all = (await this.tracker.listProjects()).filter((p) => !projectId || p.id === projectId);
    const readable = await Promise.all(all.map((p) => canRead(p.id)));
    const projects = all.filter((_, i) => readable[i]);
    if (projects.length === 0) return { rows: [], partial: false };
    let partial = false;
    const [holds, quota] = await Promise.all([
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
    ]);
    const limited = this.gitHubLimitedUntil();
    return {
      rows: criticalBlockers({
        holds: holds.flat(),
        merges,
        quota,
        gitHubLimitedUntil: limited?.toISOString() ?? null,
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
