// Part of the run service (AI-1365: a second route before a stopped task reaches Andy).
import {
  FIX_LIMITS,
  MAX_FIX_RUNS_PER_PR,
  PR_FIX_EMPTY,
  SyncOutput,
  type FixRunRecord,
  type Run,
  type RunNeedsYouReason,
  type SyncRunRecord,
  type Ticket,
} from "@andy/contracts";
import { isBranchMovedPush } from "../failure-cause";
import { behindLeaseWords } from "../file-leases";
import { fixCapUse, fixRunsOf, freeMainRetry, isReviewFix } from "../fix-cap-note";
import {
  noPushHeldUntil,
  noPushRetryWanted,
  noPushWords,
  otherHeadWaits,
  retryAfterPlatformFix,
} from "../fix-no-push";
import { mainRetryOf } from "../main-fixed-checks";
import { dispatchCheckAt, queuedSoon } from "../dispatch-soon";
import type { FixAfterPlatformFix } from "../platform-fix-waiters";
import { mayFix } from "../fix-may-start";
import { systemReasonOf } from "../needs-you-reason";
import { isInFlight } from "../dispatch-caps";
import { syncFixQuotaLevel } from "../route-fallback";
import type { FailedCheck } from "../review-comments";
import {
  MAX_SYNC_RUNS_PER_PR_PER_DAY,
  maySync,
  syncsInLastDay,
  syncsOfPrInLastDay,
} from "../sync-runs";
import { RunCallbacks } from "./callbacks";
import { SYNC_FILES_LISTED } from "./result-checks";
import { log } from "./shared";

/** The text a second-route note quotes from a task, cut to fit the Needs-you note. */
const QUOTE_MAX = 300;

const quote = (text: string | null | undefined): string => {
  const t = (text ?? "").trim().replace(/\s+/g, " ");
  if (!t) return "it gave no reason";
  return t.length > QUOTE_MAX ? `${t.slice(0, QUOTE_MAX - 1)}…` : t;
};

const plainWait = (reason: string) => reason.replace(/_/g, " ");

/**
 * The checks a stopped update from main failed, from its own result (untrusted agent output),
 * as a fix task's failing checks. Its reason stands in when it listed no failed check.
 */
export function syncFailedChecks(output: unknown, reason: string | null): FailedCheck[] {
  const parsed = SyncOutput.safeParse(output);
  const failed = parsed.success ? parsed.data.verification.filter((c) => !c.passed) : [];
  if (failed.length === 0) return [{ name: "update from main", log: reason }];
  return failed.slice(0, FIX_LIMITS.checks).map((c) => ({
    name: `update from main: ${c.command}`.slice(0, 256),
    log: c.output || reason,
  }));
}

const MOVED = "; its push was rejected because the branch moved";

/** Whether the stopped update, its merge or its PR changes dependency or toolchain files. */
function changesTooling(run: Run, synced: SyncRunRecord, buildRun: Run | null): boolean {
  if (/dependency or toolchain files/i.test(`${synced.reason} ${run.error}`)) return true;
  return run.toolingFiles.length > 0 || (buildRun?.toolingFiles.length ?? 0) > 0;
}

/**
 * Why the PR's fix tasks leave no second route for the stopped `headSha`, as the note's sentence;
 * null when one may start. The second route already ran for this head when a fix after an
 * update pushed it (and the update on it stopped again) or ran on it.
 */
function fixSpent(fixes: readonly Run[], headSha: string): string | null {
  const tried = fixes.find(
    (f) => f.fixRun?.afterSync && (f.fixRun.pushedSha === headSha || f.fixRun.headSha === headSha),
  );
  const pushed = tried?.fixRun?.pushedSha;
  if (tried) {
    const did = pushed
      ? `pushed ${pushed.slice(0, 7)}, and this update from main still failed the checks`
      : `pushed nothing: ${quote(tried.error ?? tried.fixRun?.reason ?? tried.summary)}`;
    return ` A fix task already tried after the last stop (${tried.id}): it ${did}.`;
  }
  if (fixes.some((f) => f.fixRun?.headSha === headSha)) {
    return " A fix task already ran on this head.";
  }
  const ran = fixes.filter((f) => !isReviewFix(f));
  if (ran.filter((f) => !freeMainRetry(f, fixes)).length >= MAX_FIX_RUNS_PER_PR) {
    return ` No fix task started: the PR's fix tasks are used up (${ran.length} ran).`;
  }
  return null;
}

/** The report comment of an update from main whose failing checks went to a fix task. */
export function fixingSyncComment(synced: SyncRunRecord, summary: string | null): string {
  const files = synced.conflictFiles.slice(0, SYNC_FILES_LISTED).join(", ");
  const named = files
    ? ` (files: ${files}${synced.conflictFiles.length > SYNC_FILES_LISTED ? ", …" : ""})`
    : "";
  const said = synced.reason ? ` ${synced.reason}` : "";
  return `The update-from-main task merged main into PR #${synced.number}, but the project's checks failed after the merge${named}.${said} Nothing was pushed. A fix task has the failing checks; you are asked only if it can't fix them.${summary ? `\n\n${summary}` : ""}`;
}

/**
 * AI-1365: before an update from main or its checks reach Andy, one other route is tried. A push
 * git refused because the branch moved runs the update once more on the PR's new head; a merge
 * whose checks failed gets one fix task with those checks. The daily sync cap, the PR's fix-task
 * cap, pause, quota and the cap across projects still apply. When a route can't start, or was
 * already tried, the caller flags the ticket with what each try did.
 */
export abstract class RunSecondRoutes extends RunCallbacks {
  /**
   * An update from main that failed: null when it runs once more on the PR's new head; else the
   * words the Needs-you note adds (none when the failure wasn't a moved branch). Never throws.
   */
  protected async syncAgain(run: Run): Promise<string | null> {
    const record = run.syncRun;
    if (!record || !run.ticketId || !isBranchMovedPush(run)) return "";
    try {
      const why = await this.trySyncAgain(run, record, run.ticketId);
      return why === null ? null : `${MOVED}${why}`;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("WARNING", "update from main not tried again", { runId: run.id, error: message });
      return `${MOVED}, and another try couldn't start: ${quote(message)}`;
    }
  }

  /** The first try's words, when `run` was already the second try. */
  private async secondTryFailed(run: Run): Promise<string | null> {
    if (!run.retryOf) return null;
    const first = await this.runs.get(run.retryOf);
    const said = first?.error ? `: ${quote(first.error)}` : "";
    return ` on its second try too, after the first try (${run.retryOf}) was rejected the same way${said}`;
  }

  /** The run's project and PR #`number` (`pr` null: GitHub has none); null when it can't be read. */
  private async readPr(run: Run, number: number) {
    const project = await this.tracker.getProject(run.projectId);
    const repo = project?.repos[0];
    const read = this.codeHost?.getPullRequest?.bind(this.codeHost);
    if (!project || !repo || !read) return null;
    return { project, pr: await read(repo, number) };
  }

  /** The PR the update works on, still open on its branch; else why not. */
  private async openPr(run: Run, record: SyncRunRecord) {
    const found = await this.readPr(run, record.number);
    if (!found) return ", and its PR couldn't be read to try again";
    const { project, pr } = found;
    if (!pr || pr.state !== "open" || pr.headRef !== record.branch) {
      return `, and PR #${record.number} is no longer open on ${record.branch}`;
    }
    return { project, pr };
  }

  private async trySyncAgain(
    run: Run,
    record: SyncRunRecord,
    ticketId: string,
  ): Promise<string | null> {
    const second = await this.secondTryFailed(run);
    if (second !== null) return second;
    const open = await this.openPr(run, record);
    if (typeof open === "string") return open;
    const { project, pr } = open;
    const now = this.now();
    const ticketRuns = await this.runs.listForTicket(run.projectId, ticketId);
    const verdict = maySync(project, {
      ...(await this.capCounts(run, ticketRuns)),
      syncsToday: record.buildRunId
        ? syncsInLastDay(ticketRuns, record.buildRunId, now)
        : syncsOfPrInLastDay(ticketRuns, record.pullRequest, now),
    });
    if (verdict === "daily_cap") {
      return `, and PR #${record.number} already had ${MAX_SYNC_RUNS_PER_PR_PER_DAY} updates from main today`;
    }
    if (verdict !== "start") return `, and another try couldn't start (${plainWait(verdict)})`;
    const { buildRunId, pullRequest, number, branch } = record;
    const target = { buildRunId, pullRequest, number, branch, mergedPr: record.mergedPr ?? null };
    const again = await this.startSync(
      run.projectId,
      ticketId,
      { ...target, headSha: pr.headSha },
      run,
    );
    log("INFO", "update from main runs again on the new head", {
      runId: run.id,
      retryId: again.id,
    });
    return null;
  }

  /** The counts the sync and fix caps read, besides the PR's own. */
  private async capCounts(run: Run, ticketRuns: readonly Run[]) {
    const now = this.now();
    return {
      globalActive: (await this.activeCounts(run.projectId)).global,
      quotaLevel: await syncFixQuotaLevel(
        this.quota,
        await this.routingOf(run.projectId),
        this.now(),
      ),
      ticketBusy: ticketRuns.some((r) => r.id !== run.id && isInFlight(r, now)),
    };
  }

  /**
   * An update from main that stopped on failing checks: null when one fix task started with
   * those checks (no flag); else the sentence the `sync_stopped` note adds ("" for nothing).
   * Never throws.
   */
  protected async fixAfterSync(
    run: Run,
    synced: SyncRunRecord,
    output: unknown,
  ): Promise<string | null> {
    if (synced.outcome !== "checks_failed" || !run.ticketId) return "";
    try {
      // Out of scope (ADR-0293): a PR or merge that changes dependency or toolchain files.
      const buildRun = synced.buildRunId ? await this.runs.get(synced.buildRunId) : null;
      if (changesTooling(run, synced, buildRun)) return "";
      const ticketRuns = await this.runs.listForTicket(run.projectId, run.ticketId);
      const fixes = fixRunsOf(
        ticketRuns,
        synced.buildRunId,
        synced.buildRunId ? null : synced.pullRequest,
      );
      const spent = fixSpent(fixes, synced.headSha);
      if (spent !== null) return spent;
      const project = await this.tracker.getProject(run.projectId);
      if (!project) return "";
      const verdict = mayFix(project, await this.capCounts(run, ticketRuns));
      if (verdict !== "start") return ` No fix task started (${plainWait(verdict)}).`;
      const { buildRunId, pullRequest, number, branch, headSha } = synced;
      const started = await this.startFix(
        run.projectId,
        run.ticketId,
        { buildRunId, pullRequest, number, branch, headSha, afterSync: run.id },
        syncFailedChecks(output, synced.reason),
      );
      log("INFO", "fix task started after a stopped update from main", {
        runId: run.id,
        fixId: started.id,
      });
      return null;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log("WARNING", "no fix task after a stopped update from main", {
        runId: run.id,
        error: message,
      });
      return ` No fix task started: ${quote(message)}.`;
    }
  }

  /**
   * A fix task after a stopped update from main that pushed nothing: the ticket is flagged
   * `sync_stopped` with what both tries did. Logs, never throws.
   */
  protected async flagFixAfterSync(fix: Run, error: string | null): Promise<void> {
    const record = fix.fixRun;
    if (!record?.afterSync || !fix.ticketId) return;
    try {
      const sync = await this.runs.get(record.afterSync);
      const syncSaid = sync?.syncRun?.reason ? ` ${quote(sync.syncRun.reason)}` : "";
      const note = `Update from main stopped on PR #${record.number} (checks failed after merging main; ${record.afterSync}).${syncSaid} The fix task given those checks pushed nothing (${fix.id}): ${quote(error ?? record.reason ?? fix.summary)}.`;
      await this.flagSyncNote(fix, note);
    } catch (err) {
      log("ERROR", "fix after a sync not flagged", { runId: fix.id, error: String(err) });
    }
  }

  /**
   * AI-1391 (ADR-0708): a fix task that pushed nothing for a cause a retry can cure: true when its
   * PR head is wanted again, so nobody is flagged. The fix dispatcher (`CiFixRuns`) then starts
   * the one retry (after GitHub's API limit, once it reset: a dispatch is queued for then), flags
   * `fix_cap` when the PR's fix tasks are spent, or leaves a PR that moved on to its new head's
   * checks. A session's PR stores nothing (AI-1226): the hourly sweep looks at it. Never throws.
   */
  protected async fixAgain(run: Run): Promise<boolean> {
    const record = run.fixRun;
    if (!record?.noPush?.retry || !run.ticketId) return false;
    try {
      const { buildRunId, headSha, pullRequest } = record;
      const ticketRuns = await this.runs.listForTicket(run.projectId, run.ticketId);
      const fixes = fixRunsOf(ticketRuns, buildRunId, buildRunId ? null : pullRequest);
      if (!noPushRetryWanted(fixes, headSha)) return false;
      if (!buildRunId) return true;
      const build = await this.prBuild(run, buildRunId);
      if (!build) return false;
      // A newer head whose checks failed while this fix ran already waits: it keeps its fix.
      if (otherHeadWaits(build, headSha)) return true;
      await this.wantFix(build, headSha);
      const held = noPushHeldUntil(run);
      if (held) {
        const at = new Date(held.getTime() + 60_000).toISOString();
        // Not queued: the head stays wanted, so any later dispatch starts it.
        await queuedSoon(this.watchdog, { kind: "dispatch", projectId: run.projectId, at });
      }
      return true;
    } catch (err) {
      log("ERROR", "fix that pushed nothing not tried again", {
        runId: run.id,
        error: String(err),
      });
      return false;
    }
  }

  /**
   * AI-1547: whether main fixing the failed tests may still start one more fix on the head `run`
   * ran on, so its comment may say so (`mainRetryOf`). False when the fix tasks can't be read.
   */
  protected async mayFollowMain(run: Run): Promise<boolean> {
    const record = run.fixRun;
    if (!record || !run.ticketId) return false;
    try {
      const { buildRunId, headSha, pullRequest } = record;
      const ticketRuns = await this.runs.listForTicket(run.projectId, run.ticketId);
      const fixes = fixRunsOf(ticketRuns, buildRunId, buildRunId ? null : pullRequest);
      return mainRetryOf(fixes, headSha)?.id === run.id;
    } catch (err) {
      log("WARNING", "retry after main is fixed unknown", { runId: run.id, error: String(err) });
      return false;
    }
  }

  /** The build run that opened the PR `run` fixes, or null. */
  private async prBuild(run: Run, buildRunId: string): Promise<Run | null> {
    const build = await this.runs.get(buildRunId);
    return build?.step === "build" && build.projectId === run.projectId ? build : null;
  }

  /** Marks the build's PR head as wanting a fix, which the project's next dispatch looks at. */
  private async wantFix(build: Run, headSha: string): Promise<void> {
    const prFix = { ...PR_FIX_EMPTY, ...build.prFix, wantedHeadSha: headSha, waiting: null };
    await this.runs.update(build.id, { prFix }, ["succeeded"]);
  }

  /**
   * AI-1449 (ADR-0725): the platform fix that `stop`, a fix task the platform failed, waited on
   * closed. While its PR still stands on that commit, `stop` gets the one retry a fix that pushed
   * nothing gets: the fix dispatcher (`CiFixRuns`) starts it under every cap, or records why it
   * waits, and a session's PR is left to the hourly sweep. A second platform failure on the commit
   * is `spent`. Throws when the PR can't be read or the retry can't be recorded or queued.
   */
  async fixAfterPlatformFix(stop: Run, ticket: Ticket): Promise<FixAfterPlatformFix> {
    const record = stop.fixRun;
    if (!record) return "nothing";
    const pr = await this.prAfterPlatformFix(stop, record, ticket);
    if (pr !== "on_head") return pr;
    const { buildRunId, headSha, pullRequest } = record;
    const ticketRuns = await this.runs.listForTicket(ticket.projectId, ticket.id);
    const fixes = fixRunsOf(ticketRuns, buildRunId, buildRunId ? null : pullRequest);
    const noPush = retryAfterPlatformFix(stop, fixes);
    if (noPush === null) return "nothing";
    if (noPush === "spent") return "spent";
    await this.runs.update(stop.id, { fixRun: { ...record, noPush } }, [stop.status]);
    if (buildRunId) {
      const build = await this.prBuild(stop, buildRunId);
      if (!build) throw new Error("the build task that opened the PR is gone");
      await this.wantFix(build, headSha);
      await this.queueDispatch(stop.projectId);
    }
    const { used, cap } = fixCapUse(fixes, isReviewFix(stop));
    if (used >= cap) return "capped";
    return buildRunId ? "queued" : "next_sweep";
  }

  /**
   * Whether the PR of the stopped fix is open on the commit it ran on (`on_head`), was closed
   * without merging (`closed`), or is left to its new commit's checks or its merge (`nothing`). The platform fix held an In
   * progress ticket in Ready, where fix tasks don't look and a new build would start: while its PR
   * is open it goes back to In progress, also when a new commit is left to its own checks.
   */
  private async prAfterPlatformFix(
    stop: Run,
    record: FixRunRecord,
    ticket: Ticket,
  ): Promise<"on_head" | "closed" | "nothing"> {
    const found = await this.readPr(stop, record.number);
    if (!found) throw new Error("the PR couldn't be read: GitHub isn't connected");
    const { pr } = found;
    if (pr?.state === "merged") return "nothing";
    if (pr?.state !== "open" || pr.headRef !== record.branch) return "closed";
    if (ticket.stage === "ready") {
      const reason = `Its platform fix closed and PR #${record.number} is still open`;
      const stage = { to: "in_progress" as const, forced: false, reason };
      const { projectId, id } = ticket;
      await this.tracker.updateTicket(projectId, id, { fields: {}, stage }, "system");
    }
    return pr.headSha === record.headSha ? "on_head" : "nothing";
  }

  /** Queues the project's dispatch; with no queue (local dev) it runs now. Throws when it can't. */
  private async queueDispatch(projectId: string): Promise<void> {
    if (!this.watchdog) return this.onRunEnded?.(projectId);
    const at = dispatchCheckAt(this.now());
    await this.watchdog.scheduleCheck({ kind: "dispatch", projectId, at });
  }

  /**
   * AI-1391: a failed task's stored reason; a fix task that pushed nothing says why, and which
   * Ready tickets wait on its PR's files.
   */
  protected async withNoPush(run: Run, stored: RunNeedsYouReason): Promise<RunNeedsYouReason> {
    const record = run.fixRun;
    if (!record?.noPush || !run.ticketId) return stored;
    const ticket = { projectId: run.projectId, id: run.ticketId };
    const behind = this.fileLeases
      ? await behindLeaseWords(this.tracker, this.fileLeases, ticket)
      : "";
    return { ...stored, reason: noPushWords(record, record.noPush, behind) };
  }

  /** Flags the run's ticket `sync_stopped` with `note`; its action opens the PR (AI-715). */
  protected async flagSyncNote(run: Run, note: string): Promise<void> {
    if (!run.ticketId) return;
    await this.tracker.updateTicket(
      run.projectId,
      run.ticketId,
      {
        fields: {
          needsAttention: true,
          needsYouReason: systemReasonOf("sync_stopped", note, this.now(), run),
        },
      },
      "system",
    );
  }
}
