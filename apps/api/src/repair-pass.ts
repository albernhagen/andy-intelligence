import { RepairPass, type OpenPrPass } from "@andy/domain";
import type { Services } from "./services";
import { stallCheck } from "./stall-check";

/**
 * The hourly repair pass (AI-1512), built from the shared services: it queues one task per
 * project, which runs that project's open PR pass, closed tickets' file lease release and stall
 * check. Null without the watchdog queue that delivers it, or with neither GitHub nor the stall
 * store.
 */
export function repairPass(s: Services, openPrs: OpenPrPass | null): RepairPass | null {
  const queue = s.deps.watchdog?.queue ?? null;
  const stalls = stallCheck(s);
  if (!queue || (!openPrs && !stalls)) return null;
  const { tracker, runs: leases, wakeSoon: wake, now } = s;
  return new RepairPass({ tracker, openPrs, stalls, leases, wake, queue, now });
}
