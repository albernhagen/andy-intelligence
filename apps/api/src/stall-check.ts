import { StallCheck, StallRepair, quotaBrakeReached, quotaHeldUntil } from "@andy/domain";
import { ConnectedCodeHost } from "./github/connection";
import { gitHubLimit } from "./github/call-meter";
import type { Services } from "./services";
import { PLATFORM_PROJECT_ID } from "./services/types";

/**
 * The hourly stall check (AI-987), built from the shared services. A dated wait is GitHub's API
 * limit for the App or the quota at the project's own pause level (AI-1497): both resume agent work
 * on their own when they reset, so nothing stalls before then. Null without the stall
 * store. AI-988: each project's check is followed by the stall repair, which starts the matching
 * step or files a platform fix, through the existing start paths.
 */
export function stallCheck(s: Services): StallCheck | null {
  const stalls = s.deps.stalls;
  if (!stalls) return null;
  const repair = new StallRepair({
    tracker: s.tracker,
    stalls,
    runs: s.runs,
    runStore: s.deps.runs,
    host: s.connection ? new ConnectedCodeHost(s.connection) : null,
    syncs: s.syncer,
    fixer: s.platformFixes,
    // AI-1251: an agent PR waiting in the merge queue is flagged as queued, with its position.
    queue: s.mergeQueues,
    // AI-1065: the open PR pass runs the repair ladder on PR stalls whenever it exists.
    ladder: Boolean(s.connection && s.merges),
    // AI-1323: an owner ticket blocked by an open platform update bug waits on it.
    platformProjectId: PLATFORM_PROJECT_ID,
    // AI-1497: a stalled build waits for the 90% stop on new builds, as the dispatcher does.
    buildsHeld: async (id) =>
      quotaBrakeReached(s.deps.quota ?? null, await s.runs.routingOf(id), s.now()),
    // AI-1566: a PR that fails only what main fails too is main's fix to move, not Andy's.
    waitsOnMain: async (...args) => (await s.mainRed?.waitsOnMain(...args)) ?? false,
    now: s.now,
  });
  return new StallCheck({
    repair,
    tracker: s.tracker,
    runs: s.deps.runs,
    stalls,
    now: s.now,
    resumesAt: async (projectId) => {
      const routing = await s.runs.routingOf(projectId);
      const resets = [
        gitHubLimit.limitedUntil(),
        await quotaHeldUntil(s.deps.quota ?? null, routing, s.now()),
      ];
      const latest = resets.filter((d): d is Date => d !== null).sort((a, b) => +b - +a)[0];
      return latest?.toISOString() ?? null;
    },
  });
}
