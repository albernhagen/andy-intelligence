import { StallCheck, nextQuotaReset } from "@andy/domain";
import { gitHubLimit } from "./github/call-meter";
import type { Services } from "./services";

/**
 * The hourly stall check (AI-987), built from the shared services. A dated wait is GitHub's API
 * limit for the App or the quota at its pause level: both resume agent work on their own when they
 * reset, so nothing stalls before then. Null without the stall store or the watchdog queue that
 * delivers the check.
 */
export function stallCheck(s: Services): StallCheck | null {
  const queue = s.deps.watchdog?.queue ?? null;
  const stalls = s.deps.stalls;
  if (!queue || !stalls) return null;
  return new StallCheck({
    tracker: s.tracker,
    runs: s.deps.runs,
    stalls,
    queue,
    now: s.now,
    resumesAt: async () => {
      const resets = [gitHubLimit.limitedUntil()];
      const quota = await s.quota.status();
      if (quota.level === "pause") resets.push(nextQuotaReset(quota, s.now()));
      const latest = resets.filter((d): d is Date => d !== null).sort((a, b) => +b - +a)[0];
      return latest?.toISOString() ?? null;
    },
  });
}
