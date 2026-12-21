import type { WatchdogQueue } from "@andy/contracts";

function log(severity: "WARNING", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "dispatch-soon", ...fields }));
}

/**
 * When the queued build-queue tick for a change made at `now` runs: the start of the second after
 * next. Every change in the same one-second window shares that time, so a burst of moves queues
 * one tick (its key is per project and second), and the tick always runs after each of their
 * writes, never before one of them.
 */
export function dispatchCheckAt(now: Date): string {
  return new Date(Math.ceil((now.getTime() + 1_000) / 1_000) * 1_000).toISOString();
}

/**
 * AI-1082: wakes a project's build queue without making the caller wait for it. A user's move
 * answers once it is saved; the tick (GitHub PR reads, other projects' dispatch, starting refine)
 * runs on the background queue a second or two later (ADR-0300's pattern). With no queue, or
 * when queueing fails, it runs inline as before, so no change is left waiting. Never throws when
 * `dispatch` doesn't.
 */
export function dispatchSoon(
  queue: WatchdogQueue | null,
  dispatch: (projectId: string) => Promise<unknown>,
  now: () => Date = () => new Date(),
): (projectId: string) => Promise<void> {
  return runSoon(queue, "dispatch", dispatch, now);
}

/**
 * AI-1083: a project's Autopilot pass (which may restart agent tasks through GitHub) without making
 * the caller wait for it, as `dispatchSoon` does for the build queue. Same fallback: inline.
 */
export function autopilotPassSoon(
  queue: WatchdogQueue | null,
  pass: (projectId: string) => Promise<unknown>,
  now: () => Date = () => new Date(),
): (projectId: string) => Promise<void> {
  return runSoon(queue, "autopilot_pass", pass, now);
}

function runSoon(
  queue: WatchdogQueue | null,
  kind: "dispatch" | "autopilot_pass",
  run: (projectId: string) => Promise<unknown>,
  now: () => Date,
): (projectId: string) => Promise<void> {
  return async (projectId) => {
    if (queue) {
      try {
        // "duplicate" is fine: one for this project already runs after this change.
        await queue.scheduleCheck({ kind, projectId, at: dispatchCheckAt(now()) });
        return;
      } catch (err) {
        log("WARNING", `${kind} not queued; running it now`, { projectId, error: String(err) });
      }
    }
    await run(projectId);
  };
}
