import type { Run, SyncRunRecord } from "@andy/contracts";
import { isInFlight, wasDispatched } from "./dispatch-caps";
import { isWorkflowsRefusal } from "./failure-cause";

/** The daily cap on a PR's updates from main (ADR-0083, ADR-0747), and when reaching it needs Andy (AI-1460). */

/** Sync runs per PR in any 24 hours that count (`countedSyncs`; ADR-0028). */
export const MAX_SYNC_RUNS_PER_PR_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The PR's sync runs that count toward the daily cap: those that reached the executor, except the
 * first platform failure (ADR-0236) on each head (AI-1499). A repeat on that head counts, so it
 * still stops. `runs` are the ticket's, newest first.
 */
function countedSyncs(runs: readonly Run[], ofPr: (record: SyncRunRecord) => boolean): Run[] {
  const mine = runs.filter(
    (r) => r.step === "sync" && !!r.syncRun && ofPr(r.syncRun) && wasDispatched(r),
  );
  // Newest first, so the entry each head keeps is its oldest failure.
  const free = new Set(
    new Map(mine.filter((r) => r.failure?.platform).map((r) => [r.syncRun?.headSha, r])).values(),
  );
  return mine.filter((r) => !free.has(r));
}

const ageOf = (run: Run, now: Date) => now.getTime() - Date.parse(run.createdAt ?? "");

/** The PR's counted sync runs in the 24 hours before `now`, by the build run that opened it. */
export function syncsInLastDay(runs: readonly Run[], buildRunId: string, now: Date): number {
  return countedSyncs(runs, (s) => s.buildRunId === buildRunId).filter(
    (r) => ageOf(r, now) < DAY_MS,
  ).length;
}

/**
 * The same for the PR at `pullRequest`: a session's PR has no build run, so its runs are counted
 * by the PR (AI-715).
 */
export function syncsOfPrInLastDay(runs: readonly Run[], pullRequest: string, now: Date): number {
  return countedSyncs(runs, (s) => s.pullRequest === pullRequest).filter(
    (r) => ageOf(r, now) < DAY_MS,
  ).length;
}

/**
 * AI-1496: whether the PR's updates from main wait because its latest one was refused for the
 * App's missing workflows permission. Another is refused the same way until Andy accepts it, so
 * only one a day is tried. `runs` are the ticket's, newest first.
 */
export function heldForWorkflowsAccept(
  runs: readonly Run[],
  ofPr: (record: SyncRunRecord) => boolean,
  now: Date,
): boolean {
  const latest = runs.find(
    (r) => r.step === "sync" && !!r.syncRun && ofPr(r.syncRun) && wasDispatched(r),
  );
  if (!latest || !isWorkflowsRefusal(latest)) return false;
  return now.getTime() - Date.parse(latest.endedAt ?? latest.createdAt ?? "") < DAY_MS;
}

/**
 * AI-1460: whether a PR at the daily cap needs Andy: only when it also used the cap up in the 24
 * hours before, so main keeps outrunning it. Until then the next update starts on its own. Never
 * while an update from main still runs: that one may settle it. `runs` are the ticket's.
 */
export function capNeedsAndy(
  runs: readonly Run[],
  ofPr: (record: SyncRunRecord) => boolean,
  now: Date,
): boolean {
  if (runs.some((r) => r.step === "sync" && isInFlight(r, now))) return false;
  const dayBefore = countedSyncs(runs, ofPr).filter((r) => {
    const age = ageOf(r, now);
    return age >= DAY_MS && age < 2 * DAY_MS;
  });
  return dayBefore.length >= MAX_SYNC_RUNS_PER_PR_PER_DAY;
}

/**
 * AI-1460: whether an update from main of the ticket's newest PR waits for the daily cap to reset
 * and nobody is asked yet: a dated wait that ends on its own, so the stall check leaves it alone.
 * An agent's PR says it waits on its build run (`prSync`; whatever the recorded reason, as a full
 * global cap or low quota is noted before the daily cap); a session's PR has no such record, so its
 * runs are counted.
 */
export function waitsForSyncCap(runs: readonly Run[], now: Date): boolean {
  const build = runs.find((r) => r.step === "build" && !!r.links.pullRequest);
  if (build) {
    return (
      !!build.prSync?.waiting &&
      syncsInLastDay(runs, build.id, now) >= MAX_SYNC_RUNS_PER_PR_PER_DAY &&
      !capNeedsAndy(runs, (s) => s.buildRunId === build.id, now)
    );
  }
  const pr = runs.find((r) => r.step === "sync" && r.syncRun)?.syncRun?.pullRequest;
  return (
    !!pr &&
    syncsOfPrInLastDay(runs, pr, now) >= MAX_SYNC_RUNS_PER_PR_PER_DAY &&
    !capNeedsAndy(runs, (s) => s.pullRequest === pr, now)
  );
}
