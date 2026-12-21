import type { CodeHost, TicketEvent } from "@andy/contracts";
import { SAFE_RUN_ID, failedRunJobs, runUrl } from "./deploy-fixes";
import { SAFE_REPO, SAFE_SHA, isPlainCheckName } from "./main-fixes";

/**
 * A failed deploy's context for its tickets' fix build (AI-867). When a deploy of a ticket's
 * change fails, the ticket is flagged `deploy_failed` and gets one system comment naming the
 * deploy run (`deployRunComment`). The run is read when the fix build's prompt is built, not when
 * the deploy reports: the deploy job reports its failure while it still runs, so its own job has
 * no conclusion or full log yet. The prompt then carries the run's failed job names (plain names
 * only) and the end of one failed job's log, at most `DEPLOY_LOG_TAIL_CHARS`, as untrusted data.
 */

/** Starts the system comment that names a failed deploy's run; also how the prompt finds it. */
export const DEPLOY_RUN_PREFIX = "**Failed deploy run**";
/** Characters of the failed job's log end a fix build's prompt carries. */
export const DEPLOY_LOG_TAIL_CHARS = 2_000;

/** The deploy run a fix build reads. */
export interface FailedDeployRun {
  repo: string;
  sha: string;
  runId: string;
}

/** What a fix build's prompt carries: the run's page, its failed jobs and a log end. */
export interface FailedDeployContext {
  run: string;
  failedJobs: string[];
  logTail: string | null;
}

/** The comment for a ticket a failed deploy sent back; null when a part isn't safe to write. */
export function deployRunComment(repo: string, sha: string, runId: string): string | null {
  if (!SAFE_REPO.test(repo) || !SAFE_SHA.test(sha) || !SAFE_RUN_ID.test(runId)) return null;
  return `${DEPLOY_RUN_PREFIX}: ${runUrl(repo, runId)} (commit ${sha}). A fix build started from this ticket gets the run's failed jobs and the end of its log.`;
}

const RUN_LINE =
  /^\*\*Failed deploy run\*\*: https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/([0-9]+) \(commit ([0-9a-f]+)\)\./i;

/**
 * The failed deploy run the next fix build should read: the last system mark, while no PR opened
 * and the ticket didn't reach Verifying after it (a fix merged, or a later deploy took it back).
 * Only a `system` comment counts, so a person's comment can't point the prompt at another run.
 */
export function failedDeployRun(events: readonly TicketEvent[]): FailedDeployRun | null {
  const at = events.findLastIndex(
    (e) =>
      e.kind === "comment" && e.actor === "system" && (e.body ?? "").startsWith(DEPLOY_RUN_PREFIX),
  );
  if (at < 0) return null;
  const ended = events
    .slice(at + 1)
    .some(
      (e) =>
        (e.kind === "pr_linked" && (e.data as { state?: string }).state === "open") ||
        (e.kind === "stage_changed" && e.data.to === "verifying"),
    );
  if (ended) return null;
  const m = RUN_LINE.exec(events[at]?.body ?? "");
  if (!m?.[1] || !m[2] || !m[3]) return null;
  const [repo, runId, sha] = [m[1], m[2], m[3]];
  if (!SAFE_REPO.test(repo) || !SAFE_SHA.test(sha) || !SAFE_RUN_ID.test(runId)) return null;
  return { repo, sha, runId };
}

/**
 * Reads the run's failed jobs and the end of the first failed job's log. Job names that aren't
 * plain names are left out. Null when the host can't be read or reports no failed job.
 */
export async function deployFailureContext(
  host: Pick<CodeHost, "listHeadChecks" | "checkLog">,
  run: FailedDeployRun,
): Promise<FailedDeployContext | null> {
  const jobs = await failedRunJobs(host, run.repo, run.runId, run.sha);
  if (jobs.length === 0) return null;
  const withLog = jobs.find((j) => typeof j.id === "number");
  const log =
    withLog && typeof withLog.id === "number"
      ? await host.checkLog(run.repo, withLog.id, DEPLOY_LOG_TAIL_CHARS).catch(() => null)
      : null;
  return {
    run: runUrl(run.repo, run.runId),
    failedJobs: jobs.map((j) => j.name).filter(isPlainCheckName),
    logTail: log === null ? null : log.slice(-DEPLOY_LOG_TAIL_CHARS),
  };
}
