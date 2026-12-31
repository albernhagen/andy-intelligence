import type { Run, Ticket, WorkTracker } from "@andy/contracts";
import { flagForAndy } from "./needs-you-reason";

/**
 * The tickets that wait on a platform fix: when they are many and a cancelled fix (AI-1460), and
 * a waiting fix task's one more try (AI-1449).
 */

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

/** Waiters a reused fix comments on, so one repeating failure can't flood it (AI-687). */
export const REUSED_FIX_COMMENT_CAP = 5;
const WAITS_TOO = "it waits on this fix too.";

/** Filing order: keys are numbered in the create's own transaction, so no clock counts (AI-1512). */
export const filedOrder = (t: Pick<Ticket, "key">) => Number(t.key.split("-")[1]);
/** The fix filed first, so tickets that look at the same moment pick the same one (AI-1512). */
export const oldest = (fixes: Ticket[]): Ticket | undefined =>
  [...fixes].sort((a, b) => filedOrder(a) - filedOrder(b))[0];

/** Comments on a reused fix `how` another ticket came to wait on it: its first waiters only. */
export async function nameWaiter(
  tracker: Pick<WorkTracker, "listEvents" | "addComment">,
  fix: Ticket,
  how: string,
): Promise<void> {
  const named = (await tracker.listEvents(fix.projectId, fix.id)).filter(
    (e) => e.kind === "comment" && e.actor === "system" && e.body?.endsWith(WAITS_TOO),
  ).length;
  if (named >= REUSED_FIX_COMMENT_CAP) return;
  await tracker.addComment(fix.projectId, fix.id, `${how}; ${WAITS_TOO}`, "system");
}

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

/**
 * AI-1449: what the fix dispatcher does for a fix task the platform failed, now that its platform
 * fix closed (`RunService.fixAfterPlatformFix`). `queued`: one more on the same commit at the next
 * dispatch; `next_sweep`: the same for a session's PR, at the hourly sweep; `capped`: the PR's fix
 * tasks are used up, so the `fix_cap` rules follow; `spent`: the platform failed the extra one
 * too; `closed`: the PR was closed without merging, so no rule looks at it again; `nothing`: the PR
 * moved on or merged, or another rule or an earlier look has it.
 */
export type FixAfterPlatformFix =
  "queued" | "next_sweep" | "capped" | "spent" | "closed" | "nothing";

/** The publish step's policy refusals: a GitHub rule, or a permission the App doesn't have. */
const POLICY_REFUSAL =
  /refusing to allow|protected branch|hook declined|rule violation|\bGH\d{3}\b|hasn't accepted workflows write/i;

/**
 * AI-1464: whether a new try would be refused the same way: a sandbox block, or a publish policy
 * refusal. A size cap or a cancelled publish job can pass. The run's error is read too, since the
 * reason may be cut from the evidence line.
 */
export const refusalRepeats = ({ error, failure }: Pick<Run, "error" | "failure">): boolean =>
  failure?.cause === "sandbox_blocked" ||
  // AI-1496: a missing workflows permission is a rejected result, refused the same way.
  ((failure?.cause === "executor_limit" || failure?.cause === "result_rejected") &&
    POLICY_REFUSAL.test(`${error ?? ""}\n${failure.evidence}`));

/** When the extra fix task runs, as the ticket's comment ends; none is due for the other answers. */
const RUNS_AGAIN: Partial<Record<FixAfterPlatformFix, string>> = {
  queued: "",
  next_sweep: " at the next hourly look at session PRs",
};

/** What `restartFixTask` works with. */
interface FixTaskDeps {
  tracker: Pick<WorkTracker, "listTickets" | "addComment" | "updateTicket">;
  runs: { fixAfterPlatformFix(stop: Run, ticket: Ticket): Promise<FixAfterPlatformFix> };
  now: () => Date;
}

/**
 * AI-1449 (ADR-0725): `fix` closed and `stop` is the newest platform failure of `t`, which waits
 * on it: a stopped fix task runs once more on the same commit, or Andy is asked when that one
 * failed too or it couldn't be queued. A ticket another open platform fix holds waits for that
 * one. False: not a fix task that starts again here (an update from main, or the fix after one),
 * its PR was closed without merging, or the fix was cancelled and the refusal would repeat; after a
 * cancelled fix the ticket is then handed back.
 */
export async function restartFixTask(
  deps: FixTaskDeps,
  t: Ticket,
  fix: Ticket,
  stop: Run,
): Promise<boolean> {
  const record = stop.fixRun;
  if (stop.step !== "fix" || !record || record.afterSync || !stop.failure?.platform) return false;
  if (fix.stage === "cancelled" && refusalRepeats(stop)) return false;
  if (await heldByAnother(deps.tracker, t, fix)) return true;
  const pr = `PR #${record.number}`;
  let next: FixAfterPlatformFix;
  try {
    next = await deps.runs.fixAfterPlatformFix(stop, t);
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    log("ERROR", "fix task not queued after platform fix", { fix: fix.key, ticket: t.key, error });
    const note = `the fix task on ${pr} couldn't be queued to run again: ${error}. Open ${pr} and finish the fix there, unless a later look at the PR starts it.`;
    await askOnPr(deps, t, fix, note);
    return true;
  }
  log("INFO", "fix task looked at after platform fix", { fix: fix.key, ticket: t.key, next });
  if (next === "closed") return false;
  if (next === "spent" && !toldStalled(t)) {
    const note = `the platform stopped the extra fix task on ${pr} too (${stop.id}), so no third one starts on this commit. Open ${pr} and finish the fix there; a new commit gets its own checks.`;
    await askOnPr(deps, t, fix, note);
  }
  const when = RUNS_AGAIN[next];
  if (when !== undefined) {
    const note = `Platform fix ${closedWords(fix)}: its fix task on ${pr} runs again on the same commit${when}.`;
    await deps.tracker.addComment(t.projectId, t.id, note, "system");
  }
  return true;
}

const closedWords = (fix: Ticket) =>
  `${fix.key} ${fix.stage === "cancelled" ? CANCELLED_WORDS : "is Done"}`;

/** Whether an open platform fix besides `fix` holds the ticket too. */
async function heldByAnother(
  tracker: Pick<WorkTracker, "listTickets">,
  t: Ticket,
  fix: Ticket,
): Promise<boolean> {
  const others = t.blockedBy.filter((k) => k !== fix.key);
  if (others.length === 0) return false;
  return (await tracker.listTickets(fix.projectId)).some(
    (o) => isOpen(o) && others.includes(o.key) && o.title.startsWith(PLATFORM_FIX_PREFIX),
  );
}

/** Whether the ticket was already told so: the same close may be handled twice. */
const toldStalled = (t: Ticket) =>
  t.needsAttention && t.needsYouReason?.kind === "system" && t.needsYouReason.cause === "stalled";

/** Flags a waiting fix task's ticket `stalled`, whose action opens the PR. */
const askOnPr = (deps: FixTaskDeps, t: Ticket, fix: Ticket, note: string) =>
  flagForAndy(
    deps.tracker,
    t,
    "stalled",
    `Needs you: platform fix ${closedWords(fix)}, but ${note}`,
    deps.now(),
  );

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "platform-fixes", ...fields }));
}
