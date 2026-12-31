import {
  ScanAlertsError,
  WorkTrackerError,
  type CodeHost,
  type CodeHostEvent,
  type Project,
  type PullRequest,
  type Run,
  type RunMetrics,
  type RunOutcome,
  InMemoryMergeQueueStore,
  type MergeMode,
  type MergeQueueEntry,
  type ReviewFindingSource,
  type RunStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { AGENT_BRANCH, FAILING_CONCLUSIONS, mayBeAgentBranch } from "./check-delivery";
import type { ChecksRunning } from "./check-delivery";
import { CODEOWNERS_PATHS, codeownersGlobs, decideGate, type GateDecision } from "./gate";
import { judgeGoMods } from "./gate-go-mod";
import { judgeManifests } from "./gate-manifest";
import { judgeWorkflows, type ReviewedFromMain, type WorkflowVerdict } from "./gate-workflow";
import {
  mainFactsFor,
  openFindingsFor,
  prFacts,
  ticketMergeMode,
  upToDateFor,
  type HeadFacts,
} from "./merge-facts";
import {
  MergeQueue,
  queueStateOf,
  type QueueJudgement,
  type QueueMergeResult,
} from "./merge-queue";
import { clearMergeHold, mergeHoldFor, notReadyWhy } from "./merge-hold-flags";
import { mergeVerdict, type MergeVerdict } from "./merge-verdict";
import { sendAlertsToFix, type FixLook } from "./scan-refusals";
import { syncPendingFor } from "./sync-runs";
import type { FileLeases } from "./file-leases";
import { agentPrWait } from "./pr-wait";
import { queueTicketFacts } from "./queue-order";
import type { TicketService } from "./tickets";

/**
 * Applies the gate to agent PRs (AI-34: workflow.md §4.5, ADR-0050, ADR-0040). On each PR or
 * finished-check delivery it re-reads the PR's current state from the host, records what the gate
 * decides on the Run, and merges when the merge verdict under the project's mode says so
 * (ADR-0124, AI-215; a project with no mode saved merges nothing, ADR-0134). On close it records outcome and
 * metrics. Only PRs on a build run's own branch are touched. Every failure leaves the PR unmerged.
 *
 * Merges into the default branch go through the repo's merge queue (AI-110, ADR-0150), judged by
 * the gate: a clean PR merges under its lease, behind main or not; a conflict is synced first.
 */

/** A check can name several PRs; each costs host reads (ADR-0028). */
const MAX_PRS_PER_CHECK = 3;
const MAX_LISTED_FILES = 20;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "gate", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 2000);

export interface GateResult {
  result: "ignored" | "assessed" | "queued" | "merged" | "merge_failed" | "closed" | "reverted";
  pr?: number;
  runId?: string;
  outcome?: RunOutcome;
  /** The squash commit of a merge, when the host reported one. */
  mergeSha?: string | null;
}

interface AgentPr {
  run: Run;
  ticket: Ticket;
}

export class PullRequestGate {
  private readonly queue: MergeQueue;

  /**
   * AI-1182 (ADR-0511): file leases, released once a PR waits only for Andy's merge, so it holds
   * back no other build; null: leases are left alone.
   */
  leases: Pick<FileLeases, "release"> | null = null;

  /**
   * AI-1232: wakes the project's build queue after a lease is released, so a Ready ticket the
   * lease held back starts now, not at the next unrelated dispatch; null: no wake.
   */
  wake: ((projectId: string) => Promise<unknown>) | null = null;

  /** AI-1484: the fix tasks' look at a PR GitHub refused to merge over its alerts; null: none. */
  fixLook: FixLook | null = null;

  /** AI-1434: whether both reviews started from the default branch passed; null: never. */
  reviewedFromMain: ReviewedFromMain | null = null;

  constructor(
    private readonly host: CodeHost,
    private readonly tracker: WorkTracker,
    private readonly runs: RunStore,
    private readonly tickets: TicketService,
    private readonly now: () => Date = () => new Date(),
    /**
     * Review findings recorded per PR head (ADR-0097), optional. Null: the review checks are the
     * record, since they fail on any open blocker, should-fix, high or critical finding (ADR-0134).
     */
    private readonly findings: ReviewFindingSource | null = null,
    /**
     * The merge queue shared by every entry point (AI-110). Null: a queue of this gate's own, in
     * memory, which serialises one process only (tests, local dev); the API passes the shared one.
     */
    queue: MergeQueue | null = null,
    /** Asks for a sync tick (sync tasks, ADR-0083) for a queued agent PR's conflict; null: none. */
    private readonly syncTick: ((projectId: string) => Promise<unknown>) | null = null,
    /**
     * AI-981: false for a second gate on the shared queue (the hourly open PR pass): it offers
     * PRs, and the webhook's gate stays the one that judges and merges the queue's entries.
     */
    judgesQueue = true,
  ) {
    this.queue = queue ?? new MergeQueue(new InMemoryMergeQueueStore(), host, now);
    if (!judgesQueue) return;
    this.queue.register("gate", {
      judge: (repo, entry) => this.judgeQueued(repo, entry),
      merge: (repo, entry, headSha) => this.mergeQueued(repo, entry, headSha),
      requestSync: async (_repo, entry) => {
        await this.syncTick?.(entry.projectId);
      },
      needsYou: (repo, entry, reason, flag, note) =>
        this.queueNeedsYou(repo, entry, reason, flag, note),
    });
  }

  /**
   * One recorded delivery. Replays never get here; a second delivery of a close is a no-op.
   * AI-574: a finished check on a non-agent branch reads nothing; a passing one waits while
   * other required checks on the head run (`checksRunning`): only the last or a failing one counts.
   */
  async apply(
    event: CodeHostEvent,
    project: Project,
    checksRunning: ChecksRunning | null = null,
  ): Promise<GateResult[]> {
    if (event.kind === "check_run") {
      if (event.action !== "completed") return [];
      if (!mayBeAgentBranch(event.checkRun.headBranch)) return [];
      const failing = FAILING_CONCLUSIONS.has(event.checkRun.conclusion ?? "");
      if (!failing && checksRunning && (await checksRunning())) return [];
      const results: GateResult[] = [];
      for (const n of event.checkRun.pullRequestNumbers.slice(0, MAX_PRS_PER_CHECK)) {
        results.push(await this.review(event.repo, n, project));
      }
      return results;
    }
    if (event.kind !== "pull_request") return [];
    const pr = event.pullRequest;
    if (event.action === "closed") return this.closed(event.repo, pr, project);
    if (["opened", "reopened", "synchronize", "ready_for_review"].includes(event.action)) {
      if (event.action === "reopened") await this.clearFailedOutcome(pr, project);
      return [await this.review(event.repo, pr.number, project)];
    }
    return [];
  }

  /**
   * AI-981: the hourly open PR pass judges a PR with no event, as a finished check would: the
   * same review, so a clean agent PR whose event was missed is offered to the merge queue.
   */
  recheck(repo: string, number: number, project: Project): Promise<GateResult> {
    return this.review(repo, number, project);
  }

  private async review(repo: string, number: number, project: Project): Promise<GateResult> {
    const pr = await this.host.getPullRequest(repo, number);
    if (!pr || pr.state !== "open") return { result: "ignored", pr: number };
    const agent = await this.agentPr(pr, project);
    if (!agent || agent.run.outcome) return { result: "ignored", pr: number };

    const { decision, ...assessed } = await this.assess(repo, pr, agent.run, agent.ticket, project);
    // Into the default branch: the merge verdict for this head (vetoed heads too, as
    // gate_not_clean), recorded in the same write as the gate's facts so the Run never shows an
    // older head's verdict.
    const judged = pr.intoDefaultBranch
      ? await this.verdictFor(
          repo,
          pr,
          agent,
          project,
          decision.wouldAutoMerge,
          assessed,
          await this.baseTip(repo, pr),
        )
      : null;
    const run = await this.runs.update(
      agent.run.id,
      {
        wouldAutoMerge: decision.wouldAutoMerge,
        gateReasons: decision.reasons,
        protectedFiles: decision.protectedFiles,
        outsideDocs: decision.outsideDocs,
        metrics: progress(agent.run.metrics, decision, pr.headSha),
        ...(judged
          ? {
              mergeMode: judged.mode,
              mergeVerdict: judged.verdict.verdict,
              verdictReasons: judged.verdict.reasons,
            }
          : {}),
      },
      ["succeeded"],
    );
    const base = { pr: number, runId: run.id };
    log("INFO", "gate assessed", { ...base, reasons: decision.reasons });
    if (agentPrWait(run)?.kind === "your_merge") await this.releaseLease(run, base);
    if (judged) log("INFO", "merge verdict", { ...base, mode: judged.mode, ...judged.verdict });
    // AI-891: in Needs-you only while Andy can merge it; a fix or an update from main first.
    const notReady = notReadyWhy(decision.reasons, judged?.verdict.reasons ?? null);
    if (notReady === null) await this.flagOnce(run, agent.ticket, decision, pr.number);
    else await this.clearHold(run, agent.ticket, pr.number, notReady);
    if (!decision.wouldAutoMerge || !judged) return { result: "assessed", ...base };
    const state = queueStateOf(judged.verdict, decision.reasons);
    // Held (main is red, AI-382): it joins the queue and merges once main is green, unasked.
    if (state !== "merge" && state !== "behind" && state !== "held") {
      return { result: "assessed", ...base };
    }
    // AI-110: only the merge queue's head merges, under its lease.
    const offered = await this.queue.offer(repo, {
      projectId: project.id,
      number: pr.number,
      kind: "gate",
      actor: "system",
      headSha: pr.headSha,
      // AI-851: blockers merge first, then board order.
      ticket: queueTicketFacts(agent.ticket),
    });
    if (offered.result === "merged") return { result: "merged", ...base };
    return { result: offered.result === "queued" ? "queued" : "assessed", ...base };
  }

  /**
   * AI-1182: a PR only Andy's merge holds keeps no file lease. Another build may then edit its
   * files; a conflict on merge goes to the update-from-main task like any other.
   */
  private async releaseLease(run: Run, base: { pr: number; runId: string }): Promise<void> {
    if (!this.leases || !run.ticketId) return;
    try {
      if (!(await this.leases.release(run.projectId, run.ticketId))) return;
      log("INFO", "file lease released: PR waits for Andy's merge", base);
    } catch (err) {
      log("ERROR", "file lease not released", { ...base, error: errorText(err) });
      return;
    }
    // A failed wake keeps the lease released: the next dispatch starts the waiting ticket.
    try {
      await this.wake?.(run.projectId);
    } catch (err) {
      log("ERROR", "build queue not woken after lease release", { ...base, error: errorText(err) });
    }
  }

  /** The default branch's tip, for "contains the latest default branch"; null when unread. */
  private async baseTip(repo: string, pr: PullRequest): Promise<string | null> {
    try {
      return await this.host.branchSha(repo, pr.baseRef);
    } catch (err) {
      log("WARNING", "base tip read failed", { pr: pr.number, error: errorText(err) });
      return null;
    }
  }

  /** The queue's judge for a build agent's PR: the same facts and verdict as `review`. */
  private async judgeQueued(repo: string, entry: MergeQueueEntry): Promise<QueueJudgement> {
    const found = await this.queuedPr(repo, entry);
    if ("gone" in found) return { state: "gone", detail: found.gone };
    const { project, pr, agent } = found;
    if (!pr.intoDefaultBranch) {
      return { state: "ineligible", headSha: pr.headSha, reasons: ["not_default_branch"] };
    }
    const baseSha = await this.baseTip(repo, pr);
    const { decision, ...assessed } = await this.assess(repo, pr, agent.run, agent.ticket, project);
    const judged = await this.verdictFor(
      repo,
      pr,
      agent,
      project,
      decision.wouldAutoMerge,
      assessed,
      baseSha,
    );
    const state = queueStateOf(judged.verdict, decision.reasons);
    const reasons = [...judged.verdict.reasons, ...decision.reasons];
    if (state === "merge") {
      return {
        state,
        headSha: pr.headSha,
        baseRef: pr.baseRef,
        baseSha: baseSha!,
        fixesMainRed: judged.verdict.fixesMainRed,
      };
    }
    if (state === "behind") return { state, headSha: pr.headSha };
    if (state === "held")
      return { state, headSha: pr.headSha, checks: judged.verdict.mainRedChecks, mainSha: baseSha };
    return { state, headSha: pr.headSha, reasons, fixesMainRed: judged.verdict.fixesMainRed };
  }

  /** The queue's merge of its head: the gate's one attempt per head, pinned to `headSha`. */
  private async mergeQueued(
    repo: string,
    entry: MergeQueueEntry,
    headSha: string,
  ): Promise<QueueMergeResult> {
    const found = await this.queuedPr(repo, entry);
    if ("gone" in found) return { merged: false, error: found.gone };
    const { project, pr, agent } = found;
    if (pr.headSha !== headSha) return { merged: false, error: "head moved" };
    const result = await this.mergeNow(repo, pr, agent, project);
    if (result.result === "merged") return { merged: true, sha: result.mergeSha ?? null };
    return {
      merged: false,
      error:
        result.result === "merge_failed"
          ? "the code host refused it (the ticket says why)"
          : "a merge of this head was already tried",
    };
  }

  /** The queue's drop on the ticket: flagged for Andy's Needs-you inbox, or a comment only. */
  private async queueNeedsYou(
    repo: string,
    entry: MergeQueueEntry,
    reason: string,
    flag: boolean,
    note: "dropped" | "held" = "dropped",
  ) {
    const found = await this.queuedPr(repo, entry);
    if ("gone" in found) {
      log("WARNING", "merge queue drop with no ticket to flag", { pr: entry.number, reason, note });
      return;
    }
    const { ticket } = found.agent;
    const text =
      note === "held"
        ? `${flag ? "Needs you: " : ""}the merge queue is holding PR #${entry.number}: ${reason}. It stays queued and merges once the default branch is green.`
        : `${flag ? "Needs you: " : ""}the merge queue dropped PR #${entry.number}: ${reason}. The merge check offers it again once it is clean, or merge it yourself.`;
    if (flag) {
      await this.tickets.flag(ticket.projectId, ticket.id, "system", {
        cause: "merge_failed",
        note: text,
      });
    }
    await this.tracker.addComment(ticket.projectId, ticket.id, text, "system");
  }

  private async queuedPr(
    repo: string,
    entry: MergeQueueEntry,
  ): Promise<{ gone: string } | { project: Project; pr: PullRequest; agent: AgentPr }> {
    const project = await this.tracker.getProject(entry.projectId);
    if (!project) return { gone: `project ${entry.projectId} is gone` };
    const pr = await this.host.getPullRequest(repo, entry.number);
    if (!pr || pr.state !== "open") {
      return { gone: `PR #${entry.number} is ${pr?.state ?? "not found"}` };
    }
    const agent = await this.agentPr(pr, project);
    if (!agent || agent.run.outcome) {
      return { gone: `PR #${entry.number} is no longer a build agent's open PR` };
    }
    return { project, pr, agent };
  }

  /**
   * The merge verdict for the PR's head. The mode is the ticket's: the stricter of the project's
   * saved mode and any ticket or epic override (`effectiveTicketMergeMode`); a project with no
   * saved mode stays unset, so nothing merges (ADR-0134).
   */
  private async verdictFor(
    repo: string,
    pr: PullRequest,
    { ticket, run }: AgentPr,
    project: Project,
    gateClean: boolean,
    head: HeadFacts & { workflows?: WorkflowVerdict | undefined },
    /** The default branch's tip the head must contain; null: unknown (wait). */
    baseSha: string | null,
  ): Promise<{ mode: MergeMode | null; verdict: MergeVerdict }> {
    // The repo index caches projects for a minute: read the mode now.
    const fresh = (await this.tracker.getProject(project.id)) ?? project;
    const mode = await this.ticketMode(fresh, ticket);
    const verdict = mergeVerdict(
      {
        gateClean,
        files: head.files,
        ...prFacts(pr),
        upToDate: await upToDateFor(this.host, repo, pr, baseSha, "gate"),
        // AI-982 (ADR-0481): findings the platform moved to follow-up tickets on this head.
        openFindings: await this.openFindings(
          project.id,
          repo,
          pr,
          run.prFix?.deferral?.headSha === pr.headSha && run.prFix.deferral.tickets.length > 0,
        ),
        readyForReview: ticket.stage === "ready_for_review",
        // ADR-0659: on Autopilot only the short kept list holds it.
        autopilot: fresh.autopilot === true,
        clearedWorkflows: head.workflows?.cleared,
        // AI-596 (ADR-0219): main's checks, and whether this head fixes a red main.
        ...(await mainFactsFor(this.host, repo, pr, baseSha, head, "gate")),
      },
      mode,
    );
    return { mode, verdict };
  }

  /** The ticket's mode: the stricter of the project's, its own override and its epic's. */
  private ticketMode(project: Project, ticket: Ticket): Promise<MergeMode | null> {
    return ticketMergeMode(this.tracker, project, ticket);
  }

  /** Open findings recorded for this head (`openFindingsFor`); null: wait. */
  private openFindings(
    projectId: string,
    repo: string,
    pr: PullRequest,
    deferred: boolean,
  ): Promise<number | null> {
    return openFindingsFor(this.findings, projectId, repo, { ...pr, deferred }, "gate");
  }

  /**
   * One attempt per head commit: the claim is atomic, and a failure is left to Andy (no retry). A
   * new commit is a new head, assessed afresh. AI-1484: a refusal over code scanning alerts goes
   * to a fix task instead, and frees the attempt for when the alerts change.
   */
  private async mergeNow(
    repo: string,
    pr: PullRequest,
    { run, ticket }: AgentPr,
    project: Project,
  ): Promise<GateResult> {
    // The mode that allowed the merge, for the ticket's record.
    const mode = await this.ticketMode(project, ticket);
    const base = { pr: pr.number, runId: run.id };
    if (run.mergeAttemptedSha === pr.headSha) return { result: "assessed", ...base };
    try {
      await this.runs.update(run.id, { mergeAttemptedSha: pr.headSha, mergeError: null }, [
        "succeeded",
      ]);
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        return { result: "assessed", ...base };
      }
      throw err;
    }
    let sha: string | null;
    try {
      sha = await this.host.mergePullRequest(repo, pr.number, pr.headSha);
    } catch (err) {
      const mergeError = errorText(err);
      log("ERROR", "auto-merge failed", { ...base, error: mergeError });
      if (err instanceof ScanAlertsError) {
        const deps = { runs: this.runs, host: this.host, look: this.fixLook };
        if (await sendAlertsToFix(deps, { project, repo, pr, run }, err)) {
          const text = `GitHub refused to merge PR #${pr.number}: ${err.tool} found alerts that block it. They go to a fix task, within the PR's fix limits. If you dismiss them on GitHub instead, the merge is tried again.`;
          await this.tracker.addComment(ticket.projectId, ticket.id, text, "system");
          return { result: "merge_failed", ...base };
        }
      }
      await this.runs.update(run.id, { mergeError }, ["succeeded"]);
      const note = `Auto-merge of PR #${pr.number} failed; it waits for you: ${mergeError}`;
      await this.tickets.flag(ticket.projectId, ticket.id, "system", {
        cause: "merge_failed",
        note,
      });
      await this.tracker.addComment(ticket.projectId, ticket.id, note, "system");
      return { result: "merge_failed", ...base };
    }
    log("INFO", "auto-merged", { ...base, mode, sha });
    // ADR-0124 "Record": each merge without Andy says which mode allowed it.
    await this.tracker.addComment(
      ticket.projectId,
      ticket.id,
      `The merge check merged PR #${pr.number} under merge mode ${mode ?? "unknown"}: every check and both reviews passed and the merge verdict allowed it.`,
      "system",
    );
    return { result: "merged", ...base, mergeSha: sha };
  }

  private async closed(repo: string, pr: PullRequest, project: Project): Promise<GateResult[]> {
    const results: GateResult[] = [];
    if (pr.state === "merged") {
      const reverted = await this.markReverted(repo, pr, project);
      if (reverted) results.push(reverted);
    }
    const agent = await this.agentPr(pr, project);
    if (!agent || agent.run.outcome) return results;
    const { run, ticket } = agent;
    let decision: GateDecision | null = null;
    try {
      decision = (await this.assess(repo, pr, run, ticket, project)).decision;
    } catch (err) {
      log("WARNING", "gate read failed at close", { runId: run.id, error: errorText(err) });
    }
    const andyCommits = await this.countAndyCommits(repo, pr, run);
    const metrics = await this.finalMetrics(run, ticket, pr, decision, andyCommits);
    const outcome = outcomeOf(pr.state === "merged", metrics);
    await this.runs.update(
      run.id,
      {
        outcome,
        metrics,
        ...(decision
          ? {
              wouldAutoMerge: decision.wouldAutoMerge,
              gateReasons: decision.reasons,
              protectedFiles: decision.protectedFiles,
              outsideDocs: decision.outsideDocs,
            }
          : {}),
      },
      ["succeeded"],
    );
    log("INFO", "run outcome recorded", { pr: pr.number, runId: run.id, outcome });
    results.push({ result: "closed", pr: pr.number, runId: run.id, outcome });
    return results;
  }

  private async finalMetrics(
    run: Run,
    ticket: Ticket,
    pr: PullRequest,
    decision: GateDecision | null,
    andyCommits: number | null,
  ): Promise<RunMetrics> {
    const seen = decision ? progress(run.metrics, decision, pr.headSha) : emptyOr(run.metrics);
    const events = await this.tracker.listEvents(ticket.projectId, ticket.id);
    const reworks = events.filter(
      (e) =>
        e.kind === "stage_changed" &&
        e.data.from === "ready_for_review" &&
        e.data.to === "in_progress" &&
        e.createdAt >= (run.createdAt ?? ""),
    ).length;
    return {
      ...seen,
      ciGreenFirstTry: seen.ciGreenFirstTry ?? (pr.state === "merged" ? true : null),
      reviewBlockers: seen.reviewFailures.length,
      andyCommits,
      reworks,
      costEstimateUsd: run.costUsd,
    };
  }

  private async countAndyCommits(repo: string, pr: PullRequest, run: Run): Promise<number | null> {
    try {
      const commits = await this.host.listPullRequestCommits(repo, pr.number);
      if (!commits.complete) return null;
      return commits.items.filter((c) => !c.author?.endsWith("[bot]")).length;
    } catch (err) {
      log("WARNING", "commits read failed at close", { runId: run.id, error: errorText(err) });
      return null;
    }
  }

  /** A merged revert PR (GitHub's own branch name or first line) marks the original run. */
  private async markReverted(
    repo: string,
    pr: PullRequest,
    project: Project,
  ): Promise<GateResult | null> {
    if (!pr.intoDefaultBranch || pr.fromFork) return null;
    const number = revertedPullRequest(pr);
    if (number === null) return null;
    const original = await this.host.getPullRequest(repo, number);
    if (!original || original.state !== "merged") return null;
    const agent = await this.agentPr(original, project);
    if (!agent) return null;
    const { outcome } = agent.run;
    if (outcome !== "merged_clean" && outcome !== "reworked") return null;
    await this.runs.update(agent.run.id, { outcome: "reverted" }, ["succeeded"]);
    log("INFO", "run outcome reverted", { pr: number, runId: agent.run.id, by: pr.number });
    return { result: "reverted", pr: number, runId: agent.run.id, outcome: "reverted" };
  }

  /** A reopened PR is live again, so "closed unmerged" no longer describes it. */
  private async clearFailedOutcome(pr: PullRequest, project: Project): Promise<void> {
    const agent = await this.agentPr(pr, project);
    if (agent?.run.outcome === "failed") {
      await this.runs.update(agent.run.id, { outcome: null }, ["succeeded"]);
    }
  }

  private async assess(
    repo: string,
    pr: PullRequest,
    run: Run,
    ticket: Ticket,
    project: Project,
  ): Promise<HeadFacts & { decision: GateDecision; workflows: WorkflowVerdict | undefined }> {
    const rules = pr.baseRef;
    const [files, codeowners, required, checks, active] = await Promise.all([
      this.host.listChangedFiles(repo, pr.number),
      // The base branch's file: a PR can't unprotect a path by editing CODEOWNERS.
      Promise.all(CODEOWNERS_PATHS.map((p) => this.host.readFile(repo, p, rules))),
      this.host.listRequiredChecks(repo, rules),
      this.host.listHeadChecks(repo, pr.headSha),
      this.runs.listActive(run.projectId),
    ]);
    const head = { repo, pr, files: files.items, required, checks: checks.items };
    // AI-1434 (ADR-0745): off Autopilot every workflow change holds, so nothing is read.
    const workflows = project.autopilot
      ? await judgeWorkflows(this.host, this.reviewedFromMain, { ...head, projectId: project.id })
      : undefined;
    const decision = decideGate({
      workflows,
      // AI-1372: off Autopilot every package.json change holds, so nothing is read.
      manifests: project.autopilot ? await judgeManifests(this.host, head) : undefined,
      goMods: await judgeGoMods(this.host, head),
      verification: run.verification,
      draft: pr.draft,
      intoDefaultBranch: pr.intoDefaultBranch,
      files,
      codeowners: codeowners.flatMap((text) => (text === null ? [] : codeownersGlobs(text))),
      required,
      checks,
      // AI-72 (ADR-0083): never merge a head a queued or running sync run is about to replace.
      syncPending: syncPendingFor(run, active, this.now()),
      ticketType: ticket.type,
      // ADR-0296: on Autopilot only the core protected paths hold the PR for Andy.
      autopilot: project.autopilot,
      // AI-994: a required check silent long after the rest finished is named missing.
      now: this.now(),
      // AI-1235: once this head's findings moved to follow-up tickets, review runs before it stop counting.
      deferral: run.prFix?.deferral ?? null,
      // AI-1484: a merge of this head refused over code scanning alerts, while they stand.
      scanRefusal: run.prFix?.scanRefusal ?? null,
      headSha: pr.headSha,
    });
    return { decision, files, required, checks, workflows };
  }

  /**
   * AI-891: a head that isn't ready for Andy's merge takes its PR out of Needs-you; the flag
   * comes back (`flagOnce`) once a head is. Only this PR's `merge_hold` is cleared.
   */
  private async clearHold(run: Run, ticket: Ticket, number: number, why: string): Promise<void> {
    // The ticket's own flag decides, not `gateFlaggedAt`: a clear lost to a conflict is tried
    // again on the next read. The run forgets its flag only once the ticket no longer holds it.
    const held = mergeHoldFor(ticket, number);
    if (held && !(await clearMergeHold(this.tracker, ticket, number, why, this.now()))) return;
    if (run.gateFlaggedAt) await this.runs.update(run.id, { gateFlaggedAt: null }, ["succeeded"]);
  }

  private async flagOnce(
    run: Run,
    ticket: Ticket,
    decision: GateDecision,
    number: number,
  ): Promise<void> {
    if (run.gateFlaggedAt) return;
    await this.runs.update(run.id, { gateFlaggedAt: this.now().toISOString() }, ["succeeded"]);
    // A spike's protected path is also outside docs/: list it once.
    const files = [...new Set([...decision.protectedFiles, ...decision.outsideDocs])]
      .slice(0, MAX_LISTED_FILES)
      .join(", ");
    const why = decision.manifestNotes.map((n) => ` ${n}.`).join("");
    const note = `PR #${number} is green and only you merge it (${decision.reasons.join(", ")})${files ? `: ${files}` : ""}.${why} Review it, then merge it yourself or send it back.`;
    await this.tickets.flag(ticket.projectId, ticket.id, "system", { cause: "merge_hold", note });
    await this.tracker.addComment(ticket.projectId, ticket.id, note, "system");
  }

  /** The build run that owns this PR, or null for anything else (human PRs, forks, look-alikes). */
  private async agentPr(pr: PullRequest, project: Project): Promise<AgentPr | null> {
    const m = AGENT_BRANCH.exec(pr.headRef);
    if (!m || pr.fromFork) return null;
    const run = await this.runs.get(m[2]!);
    if (
      !run?.ticketId ||
      run.projectId !== project.id ||
      run.step !== "build" ||
      run.status !== "succeeded" ||
      run.branch !== pr.headRef ||
      run.links.pullRequest !== pr.url
    ) {
      log("WARNING", "agent-style branch without its run", { pr: pr.number, headRef: pr.headRef });
      return null;
    }
    const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
    return ticket && ticket.key === m[1] ? { run, ticket } : null;
  }
}

/** Failures seen so far stay seen: a later green rerun doesn't erase them. */
function progress(prior: RunMetrics | null, decision: GateDecision, sha: string): RunMetrics {
  const seen = emptyOr(prior);
  return {
    ...seen,
    ciGreenFirstTry: seen.ciGreenFirstTry === false || decision.ciFailed ? false : null,
    reviewFailures: [
      ...new Set([...seen.reviewFailures, ...decision.failedReviews.map((n) => `${n}@${sha}`)]),
    ].slice(0, 50),
  };
}

function emptyOr(metrics: RunMetrics | null): RunMetrics {
  return (
    metrics ?? {
      ciGreenFirstTry: null,
      reviewFailures: [],
      reviewBlockers: null,
      andyCommits: null,
      reworks: null,
      costEstimateUsd: null,
    }
  );
}

function outcomeOf(merged: boolean, metrics: RunMetrics): RunOutcome {
  if (!merged) return "failed";
  return (metrics.andyCommits ?? 0) === 0 && metrics.reviewBlockers === 0
    ? "merged_clean"
    : "reworked";
}

/** The PR a revert PR undoes, from GitHub's `revert-<n>-…` branch or "Reverts owner/repo#<n>". */
export function revertedPullRequest(pr: Pick<PullRequest, "headRef" | "bodyFirstLine">) {
  const m =
    /^revert-(\d{1,9})-/.exec(pr.headRef) ?? /^Reverts \S+#(\d{1,9})\b/.exec(pr.bodyFirstLine);
  return m ? Number(m[1]) : null;
}
