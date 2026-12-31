// Part of the run service (AI-727: split from runs.ts). How a reported result that needs Andy flags its ticket.
import { PR_SYNC_EMPTY, SYNC_LIMITS, type Run, type SyncRunRecord } from "@andy/contracts";
import { mergedPrSentence } from "../conflict-source";
import { needsYouReasonOf } from "../needs-you-reason";
import { log } from "./shared";
import { RunWatchdog } from "./watchdog";

/** A run's ticket flagged Needs-you: a rejected result, a rejected refine or a stopped sync. */
export abstract class RunFlags extends RunWatchdog {
  /**
   * A rejected refine result leaves its Backlog ticket in Needs-you, so Andy sees it without
   * looking: the dispatcher doesn't retry it (each try spends quota).
   */
  protected async flagFailedRefine(run: Run): Promise<void> {
    if (!run.ticketId) return;
    const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
    if (ticket?.stage !== "backlog") return;
    const needsYouReason = needsYouReasonOf(
      run,
      "task_failed",
      run.error ?? run.summary,
      this.now(),
    );
    await this.tracker.updateTicket(
      run.projectId,
      run.ticketId,
      { fields: { needsAttention: true, needsYouReason } },
      "system",
    );
  }

  /**
   * A sync that stopped (conflict_unresolved, checks_failed): no sync starts on the PR head it
   * began from (`prSync.stoppedHeadSha` on the PR's build run) but one more after 24 hours if it
   * still conflicts (ADR-0280; `syncsStoppedOn`), and the ticket is flagged; the
   * comment with the reason and files is the run's report comment. Logs, never throws.
   */
  protected async stopSyncs(
    run: Run,
    synced: SyncRunRecord,
    /** AI-1365: null when a fix task started instead of a flag; else words the flag adds. */
    second: string | null = "",
  ): Promise<void> {
    try {
      // A session PR (AI-715) has no build run: its stop is read from this run's own record.
      const buildRun = synced.buildRunId ? await this.runs.get(synced.buildRunId) : null;
      if (buildRun?.step === "build" && buildRun.projectId === run.projectId) {
        await this.runs.update(
          buildRun.id,
          {
            prSync: {
              ...PR_SYNC_EMPTY,
              ...buildRun.prSync,
              pendingSince: null,
              waiting: null,
              stoppedHeadSha: synced.headSha,
              stoppedReason: (synced.reason ?? synced.outcome ?? "").slice(0, SYNC_LIMITS.reason),
            },
          },
          ["succeeded"],
        );
      }
      if (second !== null) await this.flagSyncStop(run, synced, second);
      log("WARNING", "sync stopped", { runId: run.id, outcome: synced.outcome });
    } catch (err) {
      log("ERROR", "sync stop not recorded", { runId: run.id, error: String(err) });
    }
  }

  /**
   * AI-715: a stopped update from main flags its ticket with `sync_stopped`, whose action opens
   * the PR (the conflict is settled on its branch), naming what stopped it and the files.
   */
  protected async flagSyncStop(run: Run, synced: SyncRunRecord, also = ""): Promise<void> {
    if (!run.ticketId) return;
    const files = synced.conflictFiles;
    const named = files.length
      ? ` Files: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ", …" : ""}.`
      : "";
    const why =
      synced.outcome === "checks_failed"
        ? "checks failed after merging main"
        : "a conflict it couldn't resolve";
    const said = synced.reason ? ` ${synced.reason}` : "";
    // AI-853: and the merged PR the conflict likely came from, so Andy knows whose change met it.
    const merged = mergedPrSentence(synced.mergedPr);
    const note = `Update from main stopped on PR #${synced.number} (${why}).${said}${named}${merged}${also}`;
    await this.flagSyncNote(run, note);
  }

  /**
   * Flags the run's ticket Needs-you: a result the control plane rejected (retrying the same
   * agent rarely fixes it). `rejected`: why the result was rejected, kept on the ticket as its
   * Needs-you reason (ADR-0177).
   */
  protected async flagTicket(run: Run, rejected: string | null): Promise<void> {
    if (!run.ticketId) return;
    const needsYouReason = await this.withNoPush(
      run,
      needsYouReasonOf(run, "task_failed", rejected ?? run.error ?? run.summary, this.now()),
    );
    await this.tracker.updateTicket(
      run.projectId,
      run.ticketId,
      { fields: { needsAttention: true, needsYouReason } },
      "system",
    );
  }
}
