import type {
  CodeHost,
  MergeQueueEntry,
  MergeQueueKind,
  PullRequest,
  Run,
  RunStore,
  WorkTracker,
} from "@andy/contracts";
import { AGENT_BRANCH } from "./check-delivery";
import type { CiFixRuns } from "./ci-fix-runs";
import { MergeQueue, type QueueJudge } from "./merge-queue";

/**
 * AI-852: what the merge queue's updates from main mean for a build agent's PR (ADR-0222 stays:
 * only a conflicting PR is updated, never rebased).
 *
 * - **Count**: each update the queue asks for is recorded on the PR's build run
 *   (`queueUpdates`), so the agent task shows how often main was merged into its PR.
 * - **Back to the agent**: a PR whose checks fail after a queue update is dropped as before, but
 *   its ticket gets a comment, not a Needs-you flag, and the fix flow (`CiFixRuns`, AI-443) looks
 *   at the PR at once: once every required check has finished it starts a fix task with the
 *   failing checks, and flags Andy only when the PR's fix cap is used up. The merge check offers
 *   the fixed PR to the queue again.
 *
 * It wraps the gate's queue judge, so the queue and the gate (kept paths, ADR-0124) are unchanged.
 * A PR that isn't a build agent's open PR, any failure here, or a look that leaves no fix
 * started, waiting or cap-flagged on the new head keeps the old Needs-you flag.
 */
export class QueueUpdateFixes {
  /** The head each queued PR was last judged failed on, per `repo#number`; one per entry. */
  private readonly failedHeads = new Map<string, string>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly runs: Pick<RunStore, "get" | "update" | "listForTicket">,
    private readonly host: Pick<CodeHost, "getPullRequest">,
    private readonly fixer: Pick<CiFixRuns, "checkCompleted">,
  ) {}

  /** The gate's judge with the count and the send-back added; the other calls pass through. */
  wrap(judge: QueueJudge): QueueJudge {
    return {
      judge: async (repo, entry) => {
        const j = await judge.judge(repo, entry);
        const key = keyOf(repo, entry);
        if (j.state === "failed") this.failedHeads.set(key, j.headSha);
        else this.failedHeads.delete(key);
        return j;
      },
      merge: (repo, entry, headSha) => judge.merge(repo, entry, headSha),
      requestSync: async (repo, entry, headSha) => {
        const result = await judge.requestSync(repo, entry, headSha);
        if (result !== "conflict") await this.recordUpdate(repo, entry);
        return result;
      },
      needsYou: async (repo, entry, reason, flag, note) => {
        const failedHead = this.failedHeads.get(keyOf(repo, entry));
        this.failedHeads.delete(keyOf(repo, entry));
        const afterUpdate = flag && note !== "held" && entry.syncs > 0 && !!failedHead;
        if (afterUpdate && (await this.sendBack(repo, entry))) {
          const updates = entry.syncs === 1 ? "1 update" : `${entry.syncs} updates`;
          const sent = `${reason}, after ${updates} from main. Its agent gets a fix task with the failing checks; Andy is asked only if its fixes run out`;
          return judge.needsYou(repo, entry, sent, false, note);
        }
        return judge.needsYou(repo, entry, reason, flag, note);
      },
    };
  }

  /** Records the update count on the PR's build run. Never throws: the queue's step goes on. */
  private async recordUpdate(repo: string, entry: MergeQueueEntry): Promise<void> {
    try {
      const pr = await this.host.getPullRequest(repo, entry.number);
      const run = pr ? await this.buildRunOf(entry, pr) : null;
      if (!run) return;
      await this.runs.update(run.id, { queueUpdates: entry.syncs + 1 }, ["succeeded"]);
    } catch (err) {
      log("WARNING", "queue update count not recorded", {
        repo,
        pr: entry.number,
        error: text(err),
      });
    }
  }

  /**
   * Hands the failed PR to the fix flow. False (Andy is flagged as before) when it isn't a build
   * agent's open PR in the project's repo, or a read fails.
   */
  private async sendBack(repo: string, entry: MergeQueueEntry): Promise<boolean> {
    try {
      const project = await this.tracker.getProject(entry.projectId);
      if (project?.repos[0]?.toLowerCase() !== repo.toLowerCase()) return false;
      const pr = await this.host.getPullRequest(repo, entry.number);
      const run = pr?.state === "open" ? await this.buildRunOf(entry, pr) : null;
      if (!pr || !run) return false;
      log("INFO", "checks failed after a queue update: back to its agent", {
        repo,
        pr: pr.number,
        syncs: entry.syncs,
      });
      // The fix flow's own look, as a finished check gets: starts the fix, waits, or flags the cap.
      await this.fixer.checkCompleted(project, {
        headSha: pr.headSha,
        pullRequestNumbers: [pr.number],
        headBranch: pr.headRef,
      });
      // The look never throws and may do nothing (a failed read, checks still running, a moved
      // head): only a fix on this head, started, waiting or flagged at its cap, counts.
      const acted = await this.fixActed(entry, run, pr.headSha);
      if (!acted) {
        log("WARNING", "fix flow didn't act on the failed PR: Andy is flagged", {
          repo,
          pr: pr.number,
        });
      }
      return acted;
    } catch (err) {
      log("WARNING", "failed PR not sent back to its agent", {
        repo,
        pr: entry.number,
        error: text(err),
      });
      return false;
    }
  }

  /** True when the fix flow started, queued or cap-flagged a fix for this head of the PR. */
  private async fixActed(entry: MergeQueueEntry, run: Run, headSha: string): Promise<boolean> {
    const fresh = (await this.runs.get(run.id)) ?? run;
    const state = fresh.prFix;
    if (state?.wantedHeadSha === headSha || state?.capFlaggedHeadSha === headSha) return true;
    if (!run.ticketId) return false;
    const runs = await this.runs.listForTicket(entry.projectId, run.ticketId, "fix");
    return runs.some((f) => f.fixRun?.buildRunId === run.id && f.fixRun.headSha === headSha);
  }

  /** The succeeded build run that opened this open PR, as `CiFixRuns` finds it; null otherwise. */
  private async buildRunOf(entry: MergeQueueEntry, pr: PullRequest): Promise<Run | null> {
    const m = AGENT_BRANCH.exec(pr.headRef);
    if (!m?.[2] || pr.fromFork || pr.state !== "open") return null;
    const run = await this.runs.get(m[2]);
    const ours =
      run?.projectId === entry.projectId &&
      run.step === "build" &&
      run.status === "succeeded" &&
      run.outcome === null &&
      run.branch === pr.headRef &&
      run.links.pullRequest === pr.url;
    return ours ? run : null;
  }
}

/**
 * The shared merge queue with `QueueUpdateFixes` around the gate's judge (AI-852). The API builds
 * this one; a queue without it (tests, local dev) behaves as before.
 */
export class MergeQueueWithUpdateFixes extends MergeQueue {
  constructor(
    private readonly fixes: QueueUpdateFixes,
    ...args: ConstructorParameters<typeof MergeQueue>
  ) {
    super(...args);
  }

  override register(kind: MergeQueueKind, judge: QueueJudge): void {
    super.register(kind, kind === "gate" ? this.fixes.wrap(judge) : judge);
  }
}

const keyOf = (repo: string, entry: Pick<MergeQueueEntry, "number">) =>
  `${repo.toLowerCase()}#${entry.number}`;

const text = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 2000);

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "queue-update-fixes", ...fields }));
}
