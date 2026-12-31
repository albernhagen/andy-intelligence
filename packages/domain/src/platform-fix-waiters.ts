import type { Ticket, WorkTracker } from "@andy/contracts";

/** The tickets that wait on a platform fix (AI-1460): when they are many, and a cancelled fix. */

export const PLATFORM_FIX_PREFIX = "Fix platform: ";
/**
 * AI-1460: a platform fix this many of one project's tickets wait on is titled with
 * `WIDE_PLATFORM_FIX_PREFIX`: it stops the project's work, so it is told as blocking all work
 * (`critical-blockers.ts`). One fewer tickets wait on is an ordinary Needs-you row.
 */
export const WIDE_PLATFORM_FIX_WAITERS = 3;
export const WIDE_PLATFORM_FIX_PREFIX = `${PLATFORM_FIX_PREFIX}several tickets wait: `;
/** How a restart after a cancelled fix is worded on the ticket; also how the next one is refused. */
export const CANCELLED_WORDS = "was cancelled";

const DAY_MS = 24 * 60 * 60_000;
const isOpen = (t: Ticket) => !t.archived && t.stage !== "done" && t.stage !== "cancelled";

/**
 * Retitles `fix` once `WIDE_PLATFORM_FIX_WAITERS` open tickets of the project wait on it, so its
 * flag or merge is told as blocking all work. Best effort: the fix is filed and the tickets held
 * already.
 */
export async function markWide(
  tracker: Pick<WorkTracker, "listTickets" | "updateTicket">,
  fix: Ticket,
  projectId: string,
): Promise<void> {
  if (!fix.title.startsWith(PLATFORM_FIX_PREFIX)) return;
  if (fix.title.startsWith(WIDE_PLATFORM_FIX_PREFIX)) return;
  try {
    const waiting = (await tracker.listTickets(projectId)).filter(
      (t) => isOpen(t) && t.blockedBy.includes(fix.key),
    ).length;
    if (waiting < WIDE_PLATFORM_FIX_WAITERS) return;
    const title = `${WIDE_PLATFORM_FIX_PREFIX}${fix.title.slice(PLATFORM_FIX_PREFIX.length)}`;
    await tracker.updateTicket(fix.projectId, fix.id, { fields: { title } }, "system");
    log("WARNING", "platform fix holds several tickets", { fix: fix.key, projectId, waiting });
  } catch (err) {
    log("ERROR", "platform fix not marked wide", { fix: fix.key, error: String(err) });
  }
}

/**
 * A ticket that waited on a wide fix closed: the fix drops its wide title once no project has
 * `WIDE_PLATFORM_FIX_WAITERS` open tickets waiting on it. Best effort, as `markWide`.
 */
export async function unmarkWide(
  tracker: Pick<WorkTracker, "listProjects" | "listTickets" | "updateTicket">,
  platformProjectId: string,
  closed: Pick<Ticket, "blockedBy">,
): Promise<void> {
  if (closed.blockedBy.length === 0) return;
  try {
    const wide = (await tracker.listTickets(platformProjectId)).filter(
      (t) =>
        isOpen(t) &&
        t.title.startsWith(WIDE_PLATFORM_FIX_PREFIX) &&
        closed.blockedBy.includes(t.key),
    );
    if (wide.length === 0) return;
    const projects = await tracker.listProjects();
    const lists = await Promise.all(projects.map((p) => tracker.listTickets(p.id)));
    for (const fix of wide) {
      const most = Math.max(
        ...lists.map((l) => l.filter((t) => isOpen(t) && t.blockedBy.includes(fix.key)).length),
      );
      if (most >= WIDE_PLATFORM_FIX_WAITERS) continue;
      const title = `${PLATFORM_FIX_PREFIX}${fix.title.slice(WIDE_PLATFORM_FIX_PREFIX.length)}`;
      await tracker.updateTicket(fix.projectId, fix.id, { fields: { title } }, "system");
    }
  } catch (err) {
    log("ERROR", "wide platform fix not rechecked", { error: String(err) });
  }
}

/**
 * Whether platform fix `fixKey` held this ticket (it says so in a comment on each ticket it
 * holds), rather than the ticket only listing it in Blocked by.
 */
export async function heldBy(
  tracker: Pick<WorkTracker, "listEvents">,
  t: Ticket,
  fixKey: string,
): Promise<boolean> {
  const starts = [`Waiting on platform fix ${fixKey}: `, `Waiting on ${fixKey}: `];
  return (await tracker.listEvents(t.projectId, t.id)).some(
    (e) =>
      e.actor === "system" && e.kind === "comment" && starts.some((s) => e.body?.startsWith(s)),
  );
}

/** Whether a cancelled fix started this ticket's task again in the last 24 hours. */
export async function restartedOnCancel(
  tracker: Pick<WorkTracker, "listEvents">,
  t: Ticket,
  now: Date,
): Promise<boolean> {
  const since = now.getTime() - DAY_MS;
  return (await tracker.listEvents(t.projectId, t.id)).some(
    (e) =>
      e.actor === "system" &&
      e.kind === "comment" &&
      Date.parse(e.createdAt) > since &&
      e.body?.startsWith("Platform fix ") === true &&
      e.body.includes(CANCELLED_WORDS),
  );
}

function log(severity: "WARNING" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "platform-fixes", ...fields }));
}
