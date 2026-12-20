import type { EventActor, Project, Ticket, TicketChange, WorkTracker } from "@andy/contracts";
import { Stage as StageSchema, type Stage } from "@andy/contracts";
import { DomainError } from "./errors";
import { flagForAndy } from "./needs-you-reason";

const STAGES = StageSchema.options;

/**
 * An epic's stage follows its tickets (ADR-0164, AI-404). The stage stays stored, so every reader
 * (board, roadmap, milestone page, MCP `status` and `milestone_map`, digest, dispatch holds, epic
 * merge mode) reads one value; `syncEpicStages` keeps it in step on every ticket write.
 */

/** How far up a chain of epics one write syncs (ADR-0131 nests one level; this bounds a cycle). */
export const EPIC_SYNC_MAX_DEPTH = 5;
/**
 * Retries per epic after a failed sync (AI-865): another write landed between its read and its
 * write, or the store failed. Only once they are used up is the epic flagged `epic_sync`.
 */
export const EPIC_SYNC_RETRIES = 3;
/** The wait before the first retry; each later retry waits twice as long (100, 200, 400 ms). */
export const EPIC_SYNC_BACKOFF_MS = 100;
/**
 * The ERROR line a sync that still failed logs; an alert can match it. Reworded only with the
 * alert, if one is added.
 */
// eslint-disable-next-line glossary/terms -- a log line runbooks and ADR-0164 search for
export const EPIC_SYNC_FAILED = "epic stage sync failed";

/** The fields whose change can change a parent epic's stage. */
const SYNC_FIELDS = ["parentId", "archived", "type", "needsCheck"] as const;

/** How many of an epic's children are in each stage (archived ones too). */
export type StageCounts = Record<Stage, number>;

/** Counts per stage of the given tickets; every stage present. */
export function stageCounts(children: readonly Pick<Ticket, "stage">[]): StageCounts {
  const counts = Object.fromEntries(STAGES.map((s) => [s, 0])) as StageCounts;
  for (const c of children) counts[c.stage]++;
  return counts;
}

const total = (counts: StageCounts) => STAGES.reduce((n, s) => n + counts[s], 0);

/** "Why" for the epic's stage event: what its tickets say. */
export function epicStageReason(counts: StageCounts): string {
  return `follows its tickets: ${counts.done} of ${total(counts) - counts.cancelled} done`;
}

/**
 * The stage an epic's children give it, from their counts per stage. Cancelled children don't
 * count; archived ones do (only Done or Cancelled tickets are archived). None left → Backlog (not
 * started); all Done → Done, or Ready for review ("Waiting for your check") when `needsCheck` is on
 * and the owner hasn't closed it yet; any past Backlog → In progress; else Backlog. A child epic
 * counts by its own stage, so nesting rolls up one level at a time.
 */
export function epicStage(epic: Pick<Ticket, "stage" | "needsCheck">, counts: StageCounts): Stage {
  const counted = total(counts) - counts.cancelled;
  if (counted === 0) return "backlog";
  if (counts.done === counted) {
    if (!epic.needsCheck || epic.stage === "done") return "done";
    return "ready_for_review";
  }
  return counts.backlog < counted ? "in_progress" : "backlog";
}

/** The three states screens name; Ready for review on an epic means waiting for the owner's check. */
export type EpicState = "not_started" | "in_progress" | "waiting_for_check" | "done";

export function epicStateOf(stage: Stage): EpicState {
  if (stage === "done") return "done";
  if (stage === "ready_for_review") return "waiting_for_check";
  return stage === "backlog" || stage === "cancelled" ? "not_started" : "in_progress";
}

const log = (severity: "INFO" | "ERROR", message: string, fields: object = {}) =>
  console.log(JSON.stringify({ severity, message, component: "epic-state", ...fields }));

/**
 * Whether the integrator runs for this project's epics (AI-857): an e2e command, builds on and a
 * repo. Then an epic whose tickets have all merged waits in Ready for review ("Waiting for your
 * check") until its e2e run passes or Andy closes it (AI-858, ADR-0357).
 */
export const e2eGateOn = (p: Pick<Project, "e2eCommand" | "buildEnabled" | "repos">) =>
  p.e2eCommand !== "" && p.buildEnabled && p.repos.length > 0;

async function holdsForE2e(tracker: WorkTracker, projectId: string): Promise<boolean> {
  const project = await tracker.getProject(projectId);
  return project !== null && e2eGateOn(project);
}

/**
 * Sets one epic's stage to what its children give it, as `system`. Returns the epic after the
 * write, or null when nothing was written (not an epic, Cancelled, already in step). Leaving Done
 * unarchives it, as `TicketService.move` does. Reads (ADR-0028): the epic, and its children's
 * counts per stage by aggregation, the same however many children it has; the project only when
 * the epic would reach Done (the e2e hold, AI-858).
 */
export async function syncEpicStage(
  tracker: WorkTracker,
  projectId: string,
  epicId: string,
): Promise<Ticket | null> {
  const epic = await tracker.getTicket(projectId, epicId);
  if (!epic || epic.type !== "epic" || epic.stage === "cancelled") return null;
  const counts = await tracker.countChildrenByStage(projectId, epic.id);
  let to = epicStage(epic, counts);
  // AI-858 (ADR-0357): with an integrator to run, Done waits for its passing e2e run.
  const held = to === "done" && epic.stage !== "done" && (await holdsForE2e(tracker, projectId));
  if (held) to = "ready_for_review";
  if (to === epic.stage) return null;
  const leavesDone = epic.archived && to !== "done";
  const updated = await tracker.updateTicket(
    projectId,
    epic.id,
    {
      fields: leavesDone ? { archived: false } : {},
      stage: {
        to,
        forced: false,
        reason: `${epicStageReason(counts)}${held ? "; waits for a passing e2e run" : ""}`,
      },
      ifUpdatedAt: epic.updatedAt,
    },
    "system",
  );
  log("INFO", "epic stage follows its tickets", { epic: epic.key, from: epic.stage, to });
  return updated;
}

/**
 * A sync that still failed after its retries: the ERROR line, then the epic flagged Needs-you with
 * a comment, so it reaches Andy's inbox (and Needs-you email), then `onFlagged`. All best effort:
 * never thrown.
 */
async function reportFailedSync(
  tracker: WorkTracker,
  hooks: EpicSyncHooks,
  projectId: string,
  epicId: string,
  { key, err }: { key: string; err: unknown },
): Promise<void> {
  log("ERROR", EPIC_SYNC_FAILED, { ticket: key, epicId, projectId, error: String(err) });
  try {
    await flagForAndy(
      tracker,
      { projectId, id: epicId },
      "epic_sync",
      `Couldn't put this epic's stage in step with its tickets after ${key} changed, after ${EPIC_SYNC_RETRIES} retries (${String(err).slice(0, 200)}). Its next ticket change retries; or recompute its stage here.`,
    );
  } catch (flagErr) {
    log("ERROR", "epic stage sync failure not flagged", { epicId, error: String(flagErr) });
    return;
  }
  // AI-865: Autopilot may press the flag's button once; the hook's errors are its own.
  await hooks
    .onFlagged?.(projectId, epicId)
    .catch((hookErr: unknown) =>
      log("ERROR", "epic sync flag hook failed", { epicId, error: String(hookErr) }),
    );
}

/** Waits `ms` milliseconds: the backoff between retries. */
export type Sleep = (ms: number) => Promise<void>;

const wait: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Syncs one epic, retrying any failure up to `EPIC_SYNC_RETRIES` times with a doubling wait
 * (AI-865): each try re-reads the epic, so a write that landed first is counted.
 */
async function syncWithRetries(
  tracker: WorkTracker,
  projectId: string,
  epicId: string,
  sleep: Sleep,
): Promise<Ticket | null> {
  for (let retry = 0; ; retry++) {
    try {
      return await syncEpicStage(tracker, projectId, epicId);
    } catch (err) {
      if (retry >= EPIC_SYNC_RETRIES) throw err;
      await sleep(EPIC_SYNC_BACKOFF_MS * 2 ** retry);
    }
  }
}

/** Called with an epic that just reached Done (AI-483); its errors are its own to handle. */
export type EpicDoneHook = (epic: Ticket) => Promise<void>;

/** What `syncEpicStages` calls besides the tracker, and its wait between retries. */
export interface EpicSyncHooks {
  /** An epic was just flagged `epic_sync` (AI-865): Autopilot may press its button once. */
  onFlagged?: (projectId: string, epicId: string) => Promise<void>;
  /** The wait between retries; tests pass one that doesn't wait. */
  sleep?: Sleep;
  /**
   * AI-857 (ADR-0352): an epic's last ticket just reached Done (merged), so the sync moved the
   * epic to Done or to Waiting for your check: the integrator starts. Once per such move; Andy
   * closing an epic that waited for his check doesn't call it again. Its errors are its own.
   */
  onAllMerged?: (epic: Ticket) => Promise<void>;
}

/** Whether a sync's write means every counted ticket of the epic is Done (AI-857). */
const allMerged = (epic: Ticket) => epic.stage === "done" || epic.stage === "ready_for_review";

/** Syncs an epic, then each epic above it whose child just changed stage. */
async function syncUp(
  tracker: WorkTracker,
  projectId: string,
  epicId: string,
  /** Epics the sync moved to Done, and those whose last ticket merged (AI-857). */
  found: { done: Ticket[]; merged: Ticket[] },
  sleep: Sleep,
): Promise<void> {
  let next: string | null = epicId;
  for (let depth = 0; next && depth < EPIC_SYNC_MAX_DEPTH; depth++) {
    const synced = await syncWithRetries(tracker, projectId, next, sleep);
    if (synced?.stage === "done") found.done.push(synced);
    if (synced && allMerged(synced)) found.merged.push(synced);
    next = synced?.parentId ?? null;
  }
}

/** Whether a write can change the stage of its parent epic, or of the ticket as an epic. */
function touchesSync(change: TicketChange): boolean {
  return change.stage !== undefined || SYNC_FIELDS.some((f) => change.fields?.[f] !== undefined);
}

/**
 * The WorkTracker with every ticket write keeping epic stages in step (ADR-0164), as
 * `notifyOnNeedsYou` and `bumpOnWrite` wrap it. A write that changes a ticket's stage, parent,
 * archived flag, type or `needsCheck` syncs its parent epic (and its old parent on a reparent,
 * read before the write), the ticket itself when it is an epic (so a stray stage write, e.g. a
 * reopen, is put back in step at once), and up the chain. The sync's own writes go to the inner
 * tracker, so they never loop. A failed sync is retried with backoff (`EPIC_SYNC_RETRIES`); one
 * that still fails never fails the write: it is logged and the epic is flagged Needs-you
 * (`reportFailedSync`); the next write, the flag's button (`recomputeEpicStage`) or the fix-up
 * heals it.
 */
export function syncEpicStages(
  tracker: WorkTracker,
  onEpicDone?: EpicDoneHook,
  hooks: EpicSyncHooks = {},
): WorkTracker {
  const sleep = hooks.sleep ?? wait;
  const sync = async (
    projectId: string,
    epicIds: readonly (string | null)[],
    key: string,
    done: Ticket[] = [],
  ) => {
    const merged: Ticket[] = [];
    for (const id of new Set(epicIds.filter((x): x is string => x !== null))) {
      try {
        await syncUp(tracker, projectId, id, { done, merged }, sleep);
      } catch (err) {
        await reportFailedSync(tracker, hooks, projectId, id, { key, err });
      }
    }
    await reportDone(done);
    await reportMerged(merged);
  };
  // AI-857: each epic whose last ticket merged on this write, once; never fails the write.
  const reportMerged = async (merged: readonly Ticket[]) => {
    if (!hooks.onAllMerged) return;
    for (const epic of new Map(merged.map((e) => [e.id, e])).values()) {
      await hooks
        .onAllMerged(epic)
        .catch((err: unknown) =>
          log("ERROR", "epic merged hook failed", { epic: epic.key, error: String(err) }),
        );
    }
  };
  // AI-483: each epic that reached Done on this write, once; a hook error never fails the write.
  const reportDone = async (done: readonly Ticket[]) => {
    if (!onEpicDone) return;
    for (const epic of new Map(done.map((e) => [e.id, e])).values()) {
      await onEpicDone(epic).catch((err: unknown) =>
        log("ERROR", "epic done hook failed", { epic: epic.key, error: String(err) }),
      );
    }
  };
  const createTicket: WorkTracker["createTicket"] = async (projectId, input, actor) => {
    const created = await tracker.createTicket(projectId, input, actor);
    await sync(
      projectId,
      [created.parentId, created.type === "epic" ? created.id : null],
      created.key,
    );
    return created;
  };
  const updateTicket: WorkTracker["updateTicket"] = async (
    projectId: string,
    ticketId: string,
    change: TicketChange,
    actor: EventActor,
  ) => {
    if (!touchesSync(change)) return tracker.updateTicket(projectId, ticketId, change, actor);
    const reparents = change.fields?.parentId !== undefined;
    const before = reparents ? await tracker.getTicket(projectId, ticketId) : null;
    const after = await tracker.updateTicket(projectId, ticketId, change, actor);
    // Any other write to an epic's stage, type or flag is put back in step with its tickets.
    const self = after.type === "epic" ? after.id : null;
    // Andy closing an epic that waited for his check (ADR-0164) reaches Done on this write.
    const closed = self && change.stage?.to === "done" && after.stage === "done" ? [after] : [];
    await sync(projectId, [after.parentId, before?.parentId ?? null, self], after.key, closed);
    // An epic may have been put back in step just now: callers see the stage it ended with.
    return self ? ((await tracker.getTicket(projectId, self)) ?? after) : after;
  };
  return new Proxy(tracker, {
    get(target, prop, receiver) {
      if (prop === "createTicket") return createTicket;
      if (prop === "updateTicket") return updateTicket;
      const value: unknown = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * The `epic_sync` flag's button (AI-865): recomputes the epic's stage from its tickets, with the
 * sync's retries, then clears the flag when it was `epic_sync`. Pass the syncing tracker
 * (`syncEpicStages`), so the stage write syncs the epics above it too. Throws when the epic isn't
 * one, or the sync still fails: the flag then stays.
 */
export async function recomputeEpicStage(
  tracker: WorkTracker,
  projectId: string,
  epicId: string,
  actor: EventActor,
  sleep: Sleep = wait,
): Promise<Ticket> {
  const epic = await tracker.getTicket(projectId, epicId);
  if (!epic) throw new DomainError("invalid_reference", `ticket ${epicId} not found`);
  if (epic.type !== "epic") {
    throw new DomainError("invalid_transition", `${epic.key} is not an epic: its stage is its own`);
  }
  const synced = await syncWithRetries(tracker, projectId, epicId, sleep);
  const now = synced ?? (await tracker.getTicket(projectId, epicId)) ?? epic;
  const r = now.needsYouReason;
  if (!now.needsAttention || r?.kind !== "system" || r.cause !== "epic_sync") return now;
  log("INFO", "epic stage recomputed", { epic: now.key, stage: now.stage, actor });
  return tracker.updateTicket(
    projectId,
    epicId,
    { fields: { needsAttention: false, needsYouReason: null } },
    actor,
  );
}

/** One epic the fix-up would move: from its stored stage to the one its tickets give it. */
export interface EpicStageFix {
  id: string;
  key: string;
  title: string;
  from: Stage;
  to: Stage;
  reason: string;
}

/**
 * The epics whose stored stage differs from what their tickets give them (ADR-0164 fix-up), in
 * the order to write them: child epics before their parents. Pure: computed in memory over the
 * project's tickets, re-run up to `EPIC_SYNC_MAX_DEPTH` times so a moved child epic moves its
 * parent. Cancelled epics are left alone.
 */
export function epicStageFixes(tickets: readonly Ticket[]): EpicStageFix[] {
  const stages = new Map(tickets.map((t) => [t.id, t.stage]));
  const epics = tickets.filter((t) => t.type === "epic" && t.stage !== "cancelled");
  const children = (id: string) =>
    stageCounts(
      tickets.filter((t) => t.parentId === id).map((t) => ({ stage: stages.get(t.id)! })),
    );
  const order: string[] = [];
  for (let pass = 0; pass < EPIC_SYNC_MAX_DEPTH; pass++) {
    let changed = false;
    for (const epic of epics) {
      const now = stages.get(epic.id)!;
      const to = epicStage({ stage: now, needsCheck: epic.needsCheck }, children(epic.id));
      if (to === now) continue;
      stages.set(epic.id, to);
      // Moved again in a later pass: it goes after the child epics that moved it.
      const at = order.indexOf(epic.id);
      if (at >= 0) order.splice(at, 1);
      order.push(epic.id);
      changed = true;
    }
    if (!changed) break;
  }
  const byId = new Map(tickets.map((t) => [t.id, t]));
  return order
    .map((id) => byId.get(id)!)
    .filter((e) => stages.get(e.id) !== e.stage)
    .map((e) => ({
      id: e.id,
      key: e.key,
      title: e.title,
      from: e.stage,
      to: stages.get(e.id)!,
      reason: epicStageReason(children(e.id)),
    }));
}
