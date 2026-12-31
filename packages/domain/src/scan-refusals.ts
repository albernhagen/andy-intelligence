import {
  PR_FIX_EMPTY,
  type CodeHost,
  type Project,
  type PullRequest,
  type Run,
  type RunStore,
  type ScanAlertsError,
} from "@andy/contracts";
import type { CiFixRuns } from "./ci-fix-runs";
import { scanReading } from "./code-scanning";

/** The fix tasks' look at a PR, as a finished check gets (`CiFixRuns.checkCompleted`). */
export type FixLook = (
  project: Project,
  check: Parameters<CiFixRuns["checkCompleted"]>[1],
) => Promise<unknown>;

export interface ScanRefusalDeps {
  runs: Pick<RunStore, "get" | "update" | "listForTicket">;
  host: Pick<CodeHost, "listHeadChecks">;
  /** Null: no fix task can start, so the caller tells Andy. */
  look: FixLook | null;
}

/**
 * AI-1484 (ADR-0730): GitHub refused to merge an agent PR over code scanning alerts. The refusal
 * is recorded on the PR's build run, which makes the head count as failed (`judgedScans`) and
 * frees its merge attempt, so the merge is tried again once the tool's check says something else.
 * Then the fix tasks look at the PR at once. True when a fix task has it: started, waiting, or
 * its caps used up and Andy told by that; false leaves telling Andy to the caller.
 */
export async function sendAlertsToFix(
  { runs, host, look }: ScanRefusalDeps,
  { project, repo, pr, run }: { project: Project; repo: string; pr: PullRequest; run: Run },
  { tool }: ScanAlertsError,
): Promise<boolean> {
  try {
    const checks = await host.listHeadChecks(repo, pr.headSha, [tool]);
    const scanRefusal = { headSha: pr.headSha, tool, reading: scanReading(tool, checks.items) };
    // Read the latest copy: the fix and sync dispatchers write the same document.
    const current = (await runs.get(run.id)) ?? run;
    const flaggedBefore = current.prFix?.capFlaggedHeadSha === pr.headSha;
    await runs.update(
      run.id,
      {
        mergeAttemptedSha: null,
        wouldAutoMerge: false,
        gateReasons: ["checks_failed"],
        mergeVerdict: "wait",
        verdictReasons: ["gate_not_clean"],
        prFix: { ...PR_FIX_EMPTY, ...current.prFix, scanRefusal },
      },
      ["succeeded"],
    );
    if (!look || !run.ticketId) return false;
    await look(project, {
      headSha: pr.headSha,
      pullRequestNumbers: [pr.number],
      headBranch: pr.headRef,
    });
    const state = (await runs.get(run.id))?.prFix;
    if (state?.wantedHeadSha === pr.headSha) return true;
    // Only a flag this look set told Andy of the alerts: an older one on this head was about
    // something else, and the look starts nothing after it.
    if (!flaggedBefore && state?.capFlaggedHeadSha === pr.headSha) return true;
    // One fix per head: one that already ended on this head won't take the alerts.
    const fixes = await runs.listForTicket(run.projectId, run.ticketId, "fix");
    return fixes.some(
      (f) =>
        f.fixRun?.buildRunId === run.id &&
        f.fixRun.headSha === pr.headSha &&
        (f.status === "queued" || f.status === "running"),
    );
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "ERROR",
        message: "code scanning refusal not sent to a fix task",
        component: "scan-refusals",
        pr: pr.number,
        error: String(err).slice(0, 2000),
      }),
    );
    return false;
  }
}
