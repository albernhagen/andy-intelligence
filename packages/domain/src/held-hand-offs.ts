import { HAND_OFF_LIMITS, type HandOff, type Ticket, type WorkTracker } from "@andy/contracts";
import { flagForAndy } from "./needs-you-reason";
import { log } from "./runs/shared";

/**
 * AI-1286: a build's step only Andy can do that waits for unfinished work (a first deploy, a
 * resource another ticket makes). It is filed blocked by that work, assigned to Andy and not
 * flagged, so his inbox never shows a step he can't do yet. When its last blocker closes, the
 * closed hook flags it "A step for you" (`todo`). It sits under its blockers' epic (or none),
 * never the build's own, so an earlier epic doesn't wait on a later one's work.
 *
 * Only tickets in the build's project can hold a step: the keys are the agent's, untrusted, and
 * each is read in that project alone, so a step never reveals or waits on another project.
 */

/** In a held step's body: what the release looks for, so no other blocked ticket is flagged. */
export const HELD_LINE =
  "**Held:** this step waits for the tickets it is blocked by. It stays out of Needs you until they are all Done, then it is flagged as a step for you.";

const CLOSED = new Set<Ticket["stage"]>(["done", "cancelled"]);

/** How a held step is filed: blocked by its open blockers, under their epic or none. */
export interface HeldPlan {
  blockedBy: string[];
  parentId: string | null;
}

/**
 * The plan for a step that waits (`waitsOn`) on tickets still open in `projectId`; null when it
 * waits on none (no keys, a decision, a platform step, or every key closed or unknown), so the
 * step is flagged at once as before.
 */
export async function heldPlan(
  tracker: Pick<WorkTracker, "getTicketByKey">,
  projectId: string,
  handOff: HandOff,
): Promise<HeldPlan | null> {
  if (!handOff.onlyAndy || handOff.decision || !handOff.waitsOn?.length) return null;
  const open: Ticket[] = [];
  for (const key of handOff.waitsOn) {
    const t = await tracker.getTicketByKey(projectId, key);
    if (t && t.projectId === projectId && !t.archived && !CLOSED.has(t.stage)) open.push(t);
  }
  if (open.length === 0) return null;
  // One shared epic holds the step; a blocker that is an epic, or blockers in different epics,
  // leave it with none, so no epic waits on a step that itself waits on that epic.
  const parents = new Set(open.map((t) => (t.type === "epic" ? null : t.parentId)));
  const [parentId] = parents.size === 1 ? [...parents] : [null];
  return { blockedBy: open.map((t) => t.key), parentId: parentId ?? null };
}

/** The step a held ticket's body names, else its title; cut to a step's cap (the body is editable). */
function stepOf(t: Ticket): string {
  const step = /^\*\*Step:\*\* (.+)$/m.exec(t.body)?.[1] ?? t.title;
  return step.length > HAND_OFF_LIMITS.step ? `${step.slice(0, HAND_OFF_LIMITS.step - 1)}…` : step;
}

/**
 * Runs when a ticket reaches Done or is cancelled: flags each held step in its project that it
 * blocked and whose other blockers are all closed too. A cancelled blocker counts as closed, so
 * a step never waits forever on work that won't happen; the note says it is closed, not done.
 * Logs and goes on when one step's write fails, then throws so the caller's queue delivery is
 * retried (as it does when the read fails). Returns how many it flagged.
 */
export async function releaseHeldHandOffs(
  tracker: Pick<WorkTracker, "listTickets" | "getTicketByKey" | "updateTicket" | "addComment">,
  closed: Ticket,
  at: Date,
): Promise<number> {
  if (!CLOSED.has(closed.stage)) return 0;
  // Only the tickets this one blocks: one read that stays flat as the project grows.
  const blocked = await tracker.listTickets(closed.projectId, {
    blockedBy: closed.key,
    archived: false,
    needsAttention: false,
  });
  const held = blocked.filter((t) => !CLOSED.has(t.stage) && t.body.includes(HELD_LINE));
  let flagged = 0;
  const failed: string[] = [];
  for (const t of held) {
    try {
      if (await releaseIfSettled(tracker, t, at, closed)) flagged += 1;
    } catch (err) {
      failed.push(t.key);
      log("ERROR", "held hand-off not flagged", { ticket: t.key, error: String(err) });
    }
  }
  // Thrown after the rest are flagged, so the queue retries the delivery; a flagged step is no
  // longer read, so the retry flags only the ones that failed.
  if (failed.length > 0) throw new Error(`held hand-offs not flagged: ${failed.join(", ")}`);
  return flagged;
}

/**
 * Flags one held step when every blocker is closed (`closed` saves its read); returns whether it
 * did. Also run right after a held step is filed, so a blocker that closed between the filing
 * read and the write doesn't leave it held with nothing to release it.
 */
export async function releaseIfSettled(
  tracker: Pick<WorkTracker, "getTicketByKey" | "updateTicket" | "addComment">,
  t: Ticket,
  at: Date,
  closed: Ticket | null = null,
): Promise<boolean> {
  const blockers = await Promise.all(
    t.blockedBy.map((key) =>
      key === closed?.key ? Promise.resolve(closed) : tracker.getTicketByKey(t.projectId, key),
    ),
  );
  // A blocker no longer found was deleted: it can't hold the step.
  if (blockers.some((b) => b !== null && !CLOSED.has(b.stage))) return false;
  const all = blockers.every((b) => b === null || b.stage === "done");
  const keys = t.blockedBy.join(", ");
  const note = `A step a build left for you, now that what it waited for (${keys}) is ${all ? "Done" : "closed"}: ${stepOf(t)}`;
  await flagForAndy(tracker, t, "todo", note, at);
  return true;
}
