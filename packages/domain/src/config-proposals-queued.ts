import {
  WorkTrackerError,
  type ConfigChange,
  type ConfigChangeStore,
  type ConfigDecisionResult,
  type EventActor,
  type PrOpening,
  type WatchdogQueue,
} from "@andy/contracts";
import { rulesOf } from "./config-proposals-open-pr";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";

/**
 * An accepted config change's PR, opened in the background (AI-897, ADR-0300). With a queue,
 * Andy's accept records a claim (`prOpening`) on each change and queues the PR's opening; the
 * queued callback (`finishAccept`) opens it as the person who accepted. The changes stay pending
 * until the PR is open; a failure is stored on them for the card, and accepting again retries.
 */

/** The queued accept's callback outcome. */
export type QueuedAcceptOutcome = "accepted" | "failed" | "not_queued";

type Store = Pick<ConfigChangeStore, "get" | "setPrOpening">;
type Queue = Pick<WatchdogQueue, "scheduleCheck">;

/**
 * Claims the changes for one PR and queues its opening; the pending result, or null when it
 * can't be queued (no project, the queue call failed): the caller then opens the PR inline.
 * Refuses before any write what the PR would refuse without a GitHub call.
 */
export async function claimAccept(
  store: Store,
  queue: Queue,
  changes: readonly ConfigChange[],
  actor: EventActor,
  at: string,
): Promise<ConfigDecisionResult | null> {
  const { first } = rulesOf(changes);
  const projectId = first.change.projectId;
  if (!projectId) return null;
  const claim: PrOpening = { ids: changes.map((c) => c.id), by: actor, at, error: null };
  const claimed: ConfigChange[] = [];
  try {
    for (const change of changes) {
      claimed.push(await store.setPrOpening(change.id, claim, change.prOpening?.at ?? null));
    }
  } catch (err) {
    await release(store, claimed, at);
    if (err instanceof WorkTrackerError && err.code === "conflict") {
      throw new DomainError("not_acceptable", "a config change changed just now: reload it");
    }
    throw err;
  }
  try {
    await queue.scheduleCheck({ kind: "config_accept", projectId, changeId: first.change.id, at });
    log("config change accept queued", { projectId, ids: claim.ids });
    return { changes: claimed, pullRequest: null, failed: [], queued: true };
  } catch (err) {
    log("config change accept not queued: opening inline", { projectId, error: String(err) });
    await release(store, claimed, at);
    return null;
  }
}

/**
 * The queued callback: opens the claimed changes' PR as the person who accepted (their access
 * checked again) and marks them accepted. Nothing claimed, or the claim already failed: nothing
 * to do. A failure is stored on each change and not thrown, so the queue doesn't repeat it.
 */
export async function finishAccept(
  store: Store,
  projectId: string,
  changeId: string,
  accept: (changes: ConfigChange[], by: EventActor) => Promise<unknown>,
): Promise<QueuedAcceptOutcome> {
  const head = await store.get(changeId);
  const claim = head?.status === "pending" && head.projectId === projectId ? head.prOpening : null;
  if (!claim || claim.error !== null) return "not_queued";
  const found = await Promise.all(claim.ids.map((id) => store.get(id)));
  const changes = found.filter(
    (c): c is ConfigChange => c?.status === "pending" && c.prOpening?.at === claim.at,
  );
  if (changes.length === 0) return "not_queued";
  try {
    requireCan(claim.by, "decide_config_change", projectId);
    await accept(changes, claim.by);
    return "accepted";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const error = (err instanceof DomainError ? message : `GitHub call failed: ${message}`).slice(
      0,
      500,
    );
    for (const change of changes) {
      // Conditional on the claim: a change accepted meanwhile (a repeated delivery) is left be.
      await store.setPrOpening(change.id, { ...claim, error }, claim.at).catch(() => undefined);
    }
    log("config change PR not opened", { projectId, ids: claim.ids, error });
    return "failed";
  }
}

/** Takes the claims back (best effort): the accept didn't go ahead in the background. */
async function release(store: Store, changes: readonly ConfigChange[], at: string): Promise<void> {
  for (const change of changes) {
    await store.setPrOpening(change.id, null, at).catch(() => undefined);
  }
}

function log(message: string, fields: Record<string, unknown>): void {
  console.log(
    JSON.stringify({ severity: "INFO", message, component: "config-proposals", ...fields }),
  );
}
