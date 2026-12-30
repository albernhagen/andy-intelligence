import { SYNC_STOP_OUTCOMES, type Run, type RunStore, type SyncRunRecord } from "@andy/contracts";
import { wasDispatched } from "./dispatch-caps";

/**
 * Platform stops (AI-1394, ADR-0674). A fix task or an update from main ends with nothing pushed
 * when the executor's own run of the project's checks fails. Usually the checks really failed.
 * Sometimes the executor's check run broke before the checks ran (Dec 29: the check run's
 * `bash /tmp/agent/sync-checks.sh` was refused, so every fix and update on every project
 * stopped). That stop is the platform's, not the PR's: the same task works once the platform is
 * fixed. Before this, a stopped fix never ran on that head again (ADR-0178) and its PR sat red,
 * holding its file lease, until someone started it by hand.
 *
 * A platform stop gets one more try on the same head once the platform works again: a later fix
 * or update from main in the same project pushed (its check run passed), or
 * `PLATFORM_STOP_RETRY_AFTER_MS` passed. The stop's reason is the executor's fixed sentence; an
 * agent could write the same words, but that buys it one more task on the head, under every
 * other cap.
 */

/** How long a platform stop waits for proof the platform works before its one retry anyway. */
export const PLATFORM_STOP_RETRY_AFTER_MS = 6 * 3_600_000;

/** Runs read to look for proof the platform works again (ADR-0191: reads before fan-out). */
export const PLATFORM_HEAL_READ_MAX = 50;

const EXECUTOR_CHECKS =
  /The executor ran the project's checks after the agent and they did not pass \((.*)\); nothing was pushed/s;

/**
 * The executor's check-run problems that mean its check run broke, not the project's checks
 * (`scripts/executor-sandbox.mjs` `checkRunProblem`, and the settle step's default when the
 * check step never ran). "the checks didn't all pass" (the checks ran and failed) and "the check
 * run changed .git" (the project's own checks did it) are the PR's.
 * `checkRunProblem` writes "the checks didn't all pass" for a failed checks script too, unless
 * its output shows a permission error (AI-1406).
 */
const PLATFORM_PROBLEMS = [
  "no execution log",
  "the check used ",
  "the check made ",
  "the check ran a different command",
  "the Bash call has no result",
  "the Bash call failed in the sandbox",
  "the checks did not run",
  // AI-1418: changed-checks found the file the sandbox blocked for every failed step.
  "the sandbox blocked a file the checks read",
];

/** The executor's check-run problem in a stopped task's reason, when it is the platform's. */
export function platformProblemOf(reason: string | null | undefined): string | null {
  const problem = EXECUTOR_CHECKS.exec(reason ?? "")?.[1]?.trim();
  if (!problem) return null;
  return PLATFORM_PROBLEMS.some((p) => problem.startsWith(p)) ? problem : null;
}

/** Whether `run` is a fix (not fixed) or update from main (checks failed) the platform stopped. */
export function isPlatformStop(run: Run): boolean {
  if (run.step === "fix" && run.fixRun?.outcome === "not_fixed") {
    return platformProblemOf(run.fixRun.reason) !== null;
  }
  if (run.step === "sync" && run.syncRun?.outcome === "checks_failed") {
    return platformProblemOf(run.syncRun.reason) !== null;
  }
  return false;
}

/** Whether `run` proves the executor's check run works: a fix or update that pushed. */
export function provesCheckRun(run: Run): boolean {
  if (run.step === "fix") return run.fixRun?.outcome === "fixed" && run.fixRun.pushedSha != null;
  if (run.step === "sync")
    return run.syncRun?.outcome === "synced" && run.syncRun.pushedSha != null;
  return false;
}

const endOf = (run: Run) => Date.parse(run.endedAt ?? run.createdAt ?? "");

/**
 * Whether the platform works again since `stop` ended: a run in `recent` that started after the
 * stop ended proves the check run, or the wait passed. A stop with no time never heals.
 */
export function platformHealed(stop: Run, recent: readonly Run[], now: Date): boolean {
  const ended = endOf(stop);
  if (Number.isNaN(ended)) return false;
  if (now.getTime() - ended >= PLATFORM_STOP_RETRY_AFTER_MS) return true;
  return recent.some(
    (r) =>
      r.id !== stop.id && provesCheckRun(r) && Date.parse(r.startedAt ?? r.createdAt ?? "") > ended,
  );
}

/**
 * Whether one more fix may run on `headSha` (the PR's fix tasks, newest first): exactly one fix
 * ran on it, and the platform stopped it. A second stop on the head is final.
 */
export function fixRetryWanted(fixes: readonly Run[], headSha: string): Run | null {
  const onHead = fixes.filter((f) => f.fixRun?.headSha === headSha);
  const [only] = onHead;
  return onHead.length === 1 && only && isPlatformStop(only) ? only : null;
}

/**
 * Whether `fix` used none of its PR's fix tasks: the platform stopped it and it was the first
 * fix on its head (`fixes` newest first). The retry's own stop counts, so an agent copying the
 * executor's sentence gains one task per head at most.
 */
export function freePlatformStop(fix: Run, fixes: readonly Run[]): boolean {
  if (!isPlatformStop(fix)) return false;
  const first = fixes.findLast((f) => f.fixRun?.headSha === fix.fixRun?.headSha);
  return first?.id === fix.id;
}

/**
 * Whether the platform-stopped `run` gets its one more try on its own (and so isn't flagged):
 * no other task of its step ran on the same PR head before it. `ticketRuns` may include `run`.
 * An update's earlier runs count only when they stopped (ADR-0280's one retry per stopped head).
 */
export function retriesOnItsOwn(run: Run, ticketRuns: readonly Run[]): boolean {
  if (!isPlatformStop(run)) return false;
  const mine = run.fixRun ?? run.syncRun;
  return !ticketRuns.some((r) => {
    if (r.id === run.id || r.step !== run.step || !wasDispatched(r)) return false;
    const other = r.step === "fix" ? r.fixRun : r.syncRun;
    if (other?.pullRequest !== mine?.pullRequest || other?.headSha !== mine?.headSha) return false;
    if (r.step === "fix") return true;
    const outcome = r.syncRun?.outcome;
    return outcome === "conflict_unresolved" || outcome === "checks_failed";
  });
}

/** Reads the project's runs ended since `stop` and says whether the platform works again. */
export async function platformHealedFor(
  runStore: Pick<RunStore, "listEndedBetween">,
  stop: Run,
  now: Date,
): Promise<boolean> {
  const ended = endOf(stop);
  if (Number.isNaN(ended)) return false;
  if (now.getTime() - ended >= PLATFORM_STOP_RETRY_AFTER_MS) return true;
  const { runs } = await runStore.listEndedBetween(
    stop.projectId,
    new Date(ended).toISOString(),
    now.toISOString(),
    PLATFORM_HEAL_READ_MAX,
  );
  return platformHealed(stop, runs, now);
}

/**
 * The ticket comment for a platform stop that will run again (no "Needs you": nobody needs to
 * act yet). `summary` is the agent's own report, shown after it as today.
 */
export function platformStopComment(run: Run, summary: string | null): string {
  const record = run.fixRun ?? run.syncRun;
  const pr = `PR #${record?.number ?? "?"}`;
  const task = run.step === "fix" ? "fix task" : "update from main";
  const problem = platformProblemOf(record?.reason) ?? "the platform's check run broke";
  const hours = PLATFORM_STOP_RETRY_AFTER_MS / 3_600_000;
  const detail = summary ? `\n\n${summary}` : "";
  return `The ${task} on ${pr} pushed nothing because the platform's own check run broke before the project's checks ran (${problem}). This is the platform's fault, not the PR's, so nobody needs to act: the ${task} runs once more on this head on its own, after another fix or update in this project pushes (proof the platform works again) or after ${hours} hours. If it stops again, the ticket goes to Needs you.${detail}`;
}

/** The first sync that stopped on `headSha` for the PR `ofPr` picks; `runs` newest first. */
export function firstSyncStopOn(
  runs: readonly Run[],
  ofPr: (record: SyncRunRecord) => boolean,
  headSha: string,
): Run | null {
  const stops = runs.filter((r) => {
    const outcome = r.syncRun?.outcome;
    return (
      r.step === "sync" &&
      r.syncRun?.headSha === headSha &&
      ofPr(r.syncRun) &&
      outcome != null &&
      SYNC_STOP_OUTCOMES.includes(outcome)
    );
  });
  return stops.at(-1) ?? null;
}

/**
 * Whether the platform works again since the first stop on `headSha`, when the platform caused
 * it (AI-1394); false without a read otherwise.
 */
export async function syncStopHealed(
  runStore: Pick<RunStore, "listEndedBetween">,
  runs: readonly Run[],
  ofPr: (record: SyncRunRecord) => boolean,
  headSha: string,
  now: Date,
): Promise<boolean> {
  const first = firstSyncStopOn(runs, ofPr, headSha);
  return first !== null && isPlatformStop(first) && (await platformHealedFor(runStore, first, now));
}
