import {
  WorkTrackerError,
  type MergeBatch,
  type MergeQueueStore,
  type WatchdogQueue,
} from "@andy/contracts";

/**
 * Batches of merges into the default branch (AI-1578, ADR-0795). Each merge can make open PRs
 * conflict, and an update from main started at once is out of date after the next merge. So
 * merges that follow each other closely are one batch, and automatic updates from main wait for
 * its end: 5 minutes after its last merge, or 20 minutes after its first if merges keep coming.
 * The next merge after that opens a new batch.
 *
 * The batch's first and last merge times are kept on the repo's merge queue record, so every
 * instance and every start (webhook, a task ending, the hourly pass, the merge queue) reads the
 * same one. Nothing closes it: it is over once its end has passed.
 */

/** A merge this soon after the last one joins its batch; without one the batch ends. */
export const MERGE_BATCH_QUIET_MS = 5 * 60_000;
/** The longest a batch holds updates back, from its first merge. */
export const MERGE_BATCH_MAX_MS = 20 * 60_000;
/** Compare-and-set retries per write before giving up. */
const MAX_WRITE_RETRIES = 5;

/** When the batch ends (epoch ms) and its updates may start. */
export function mergeBatchEnd(batch: MergeBatch): number {
  return Math.min(
    Date.parse(batch.lastMergeAt) + MERGE_BATCH_QUIET_MS,
    Date.parse(batch.firstMergeAt) + MERGE_BATCH_MAX_MS,
  );
}

/** Whether more merges may still join the batch, so updates from main wait. */
export const mergeBatchOpen = (batch: MergeBatch | undefined, now: Date): boolean =>
  batch !== undefined && now.getTime() < mergeBatchEnd(batch);

/** The batch after a merge at `now`: the open one with its last merge moved on, else a new one. */
export function withMerge(batch: MergeBatch | undefined, now: Date): MergeBatch {
  const at = now.toISOString();
  if (!batch || !mergeBatchOpen(batch, now)) return { firstMergeAt: at, lastMergeAt: at };
  // Instances' clocks differ a little: the last merge never moves back.
  return { ...batch, lastMergeAt: at > batch.lastMergeAt ? at : batch.lastMergeAt };
}

/** Records merges and queues the check that starts the batch's updates from main. */
export class MergeBatches {
  constructor(
    private readonly store: MergeQueueStore,
    private readonly queue: Pick<WatchdogQueue, "scheduleCheck">,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Whether updates from main in `repo` wait for more merges. */
  async open(repo: string): Promise<boolean> {
    return mergeBatchOpen((await this.store.get(repo)).mergeBatch, this.now());
  }

  /**
   * A merge into `repo`'s default branch: joins or opens its batch, then queues the project's check
   * for the batch's end. Each merge queues one; one delivered before the end (a later merge moved
   * it) does nothing. A check that can't be queued is logged: the hourly open PR pass then starts
   * the updates. Throws when the batch can't be recorded.
   */
  async merged(projectId: string, repo: string): Promise<void> {
    const at = new Date(mergeBatchEnd(await this.record(repo))).toISOString();
    try {
      await this.queue.scheduleCheck({ kind: "merge_batch", projectId, at });
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message:
            "updates from main after a batch of merges not queued: the hourly pass starts them",
          component: "merge-batch",
          projectId,
          at,
          error: String(err).slice(0, 300),
        }),
      );
    }
  }

  private async record(repo: string): Promise<MergeBatch> {
    for (let i = 0; i < MAX_WRITE_RETRIES; i++) {
      const q = await this.store.get(repo);
      const mergeBatch = withMerge(q.mergeBatch, this.now());
      try {
        await this.store.put({ ...q, mergeBatch }, q.version);
        return mergeBatch;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
    throw new Error(`the merge queue record of ${repo} kept changing: batch not recorded`);
  }
}
