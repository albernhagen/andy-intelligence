import type {
  BaselineRepoStatus,
  MergeQueueState,
  Project,
  UpdateFailure,
  UpdateFailureCause,
} from "@andy/contracts";
import { UPDATE_RETRY_RULES, updateRetryAt } from "@andy/domain";
import type { AutoUpdateOutcome } from "./baseline-drift";
import type { SettingsRetry } from "./settings-retry";

/**
 * AI-1059: a failed automatic platform files update, kept for the project's read, and its one retry.
 * GitHub's API limit and a red default branch clear on their own, so the project's update is
 * queued once more for when they should have cleared (`updateRetryAt`); the retry queues none,
 * and any other cause is never retried. Failures live in this API instance only (capped).
 */

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "baseline-drift", ...fields }));
}

const ERROR_MAX = 300;
/** Repos' failures kept per instance; the oldest goes first. */
const FAILURES_MAX = 200;

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX);

/**
 * What an automatic update needs to retry a failure once: the queue and GitHub's limit reset (the
 * settings retry's), and the repo's red default branch from its merge queue (the failing checks;
 * null when green).
 */
export interface UpdateRetryDeps {
  retry: SettingsRetry;
  mainRed: (repo: string) => Promise<string[] | null>;
}

/** A red-main hold older than this is stale: it no longer stops an automatic update. */
export const MAIN_RED_STALE_MS = 24 * 60 * 60_000;

/**
 * The failing checks of a repo's red-main hold that is still live, else null. The merge queue
 * releases a hold only when it judges an entry (ADR-0154) or empties, so a hold with no entry
 * waiting, or one older than `MAIN_RED_STALE_MS`, is stale and doesn't block the update.
 */
export function liveMainRed(
  q: Pick<MergeQueueState, "entries" | "mainRed">,
  now: Date,
): string[] | null {
  const hold = q.mainRed;
  if (!hold || q.entries.length === 0) return null;
  if (now.getTime() - Date.parse(hold.since) > MAIN_RED_STALE_MS) return null;
  return hold.checks;
}

/** One repo's failed automatic update at a source commit. */
interface FailedUpdate extends UpdateFailure {
  sha: string;
}

export class UpdateFailures {
  private readonly failures = new Map<string, FailedUpdate>();

  /** `deps` null: failures are shown, never retried, and a red main is not checked. */
  constructor(
    private readonly deps: UpdateRetryDeps | null,
    private readonly now: () => Date,
  ) {}

  /** A read repo's failed automatic update at `sha`, while it still differs. */
  withFailure(status: BaselineRepoStatus, sha: string): BaselineRepoStatus {
    const failed = this.failures.get(status.repo.toLowerCase());
    if (status.state !== "read" || status.upToDate || status.openPr?.current) return status;
    if (!failed || failed.sha !== sha) return status;
    const { cause, error, retryAt, retried } = failed;
    return { ...status, updateFailure: { cause, error, retryAt, retried } };
  }

  /** False for a repo this instance saw fail for a cause that doesn't clear on its own. */
  retriable(repo: string): boolean {
    const f = this.failures.get(repo.toLowerCase());
    return !f || UPDATE_RETRY_RULES[f.cause].retry;
  }

  /**
   * A repo whose default branch is red gets no update PR now (its checks can't pass): a failed
   * outcome with that cause, retried once later. A failed read lets the update go on.
   */
  async redMain(repo: string): Promise<AutoUpdateOutcome | null> {
    if (!this.deps) return null;
    try {
      const checks = await this.deps.mainRed(repo);
      if (!checks) return null;
      const error = `failing checks: ${checks.join(", ") || "unknown"}`.slice(0, ERROR_MAX);
      return { repo, result: "failed", error, cause: "red_main" };
    } catch (err) {
      log("WARNING", "baseline auto update: merge queue unreadable", {
        repo,
        error: errorText(err),
      });
      return null;
    }
  }

  /**
   * Keeps each failed repo's cause for the project's read and queues one retry per project whose
   * failures include a cause that clears on its own (`attempt` 1 only: a retry queues none). An
   * opened, current or waiting repo clears its failure. Never throws.
   */
  async record(
    targets: { project: Project; repo: string }[],
    outcomes: AutoUpdateOutcome[],
    sha: string,
    attempt: 1 | 2,
  ): Promise<void> {
    const projectOf = new Map(targets.map((t) => [t.repo.toLowerCase(), t.project.id]));
    const queued = new Map<string, string>();
    for (const o of outcomes) {
      const key = o.repo.toLowerCase();
      if (o.result === "over_cap" || o.result === "timed_out" || o.result === "paused") continue;
      this.failures.delete(key);
      if (o.result !== "failed") continue;
      const cause = o.cause ?? "other";
      const projectId = projectOf.get(key);
      const clears = UPDATE_RETRY_RULES[cause].retry;
      let retryAt: string | null = null;
      if (projectId && clears) {
        retryAt = queued.get(projectId) ?? (await this.queueRetry(projectId, cause, attempt));
        if (retryAt) queued.set(projectId, retryAt);
      }
      // Any failure on the retry run is the retried one: it isn't retried again.
      const retried = attempt === 2;
      this.failures.set(key, { sha, cause, error: o.error, retryAt, retried });
      if (this.failures.size > FAILURES_MAX) {
        const oldest = this.failures.keys().next().value;
        if (oldest !== undefined) this.failures.delete(oldest);
      }
    }
  }

  /** Queues the project's one retry for when `cause` should have cleared; null when none. */
  private async queueRetry(
    projectId: string,
    cause: UpdateFailureCause,
    attempt: 1 | 2,
  ): Promise<string | null> {
    const retry = this.deps?.retry;
    const queue = retry?.queue;
    if (!retry || !queue) return null;
    const when = updateRetryAt(cause, attempt, this.now(), retry.limitedUntil());
    if (!when) return null;
    const at = when.toISOString();
    try {
      await queue.scheduleCheck({ kind: "update_retry", projectId, at });
      log("INFO", "baseline auto update retry queued", { projectId, cause, at });
      return at;
    } catch (err) {
      log("ERROR", "baseline auto update retry not queued", { projectId, error: errorText(err) });
      return null;
    }
  }
}
