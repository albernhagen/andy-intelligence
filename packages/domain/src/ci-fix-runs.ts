import {
  FIX_LIMITS,
  MAX_REVIEW_FIX_RUNS_PER_PR,
  PR_FIX_EMPTY,
  type CodeHost,
  type FixWaitReason,
  type NewTicket,
  type PrFixState,
  type Project,
  type PullRequest,
  type QuotaLevel,
  type QuotaStore,
  type Run,
  type RunStore,
  type Stage,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  agentPrRuns,
  dueFixes,
  prNumberOf,
  rotate,
  waitingFixes,
  waitsForMain,
} from "./agent-pr-runs";
import { AGENT_BRANCH, mayBeAgentBranch, type ChecksRunning } from "./check-delivery";
import { isInFlight } from "./dispatch-caps";
import { mayFix } from "./fix-may-start";
import { fixRetryWanted, platformHealedFor } from "./platform-stops";
import { noPushHeldUntil, noPushRetryWanted } from "./fix-no-push";
import { syncFixQuotaLevel } from "./route-fallback";
import type { RunService } from "./runs";
import { DomainError } from "./tickets";
import { isSessionPr, linkedSessionPrs } from "./sync-runs";
import { flagFixCap, type CapListeners } from "./fix-cap-flag";
import { fixCapNote, fixCapUse, fixRunsOf, type FixCapNoteInput } from "./fix-cap-note";
import { urgentFirst } from "./urgent";
import { previewFailureLine, previewFailureOn } from "./preview-gate";
import { failedCheckOf } from "./code-scanning";
import { failedRequiredChecks, redSince } from "./failed-required-checks";
import { mainRetryDue, mayRetryOnMain, mergeFixedMain, noteMergedHead } from "./main-fixed-checks";
import type { MainRedHold } from "./main-red-hold";
import { settleMissing } from "./missing-check-flag";
import {
  deferFromMain,
  deferLeftovers,
  type DeferralInput,
  type DeferralLook as Look,
  type StoredReviews,
} from "./review-deferral-filer";
import { findingsLine, reviewHasFindings } from "./review-comments";
import type { FailedCheck, ReviewFindings } from "./review-comments";
import { headReviewsOf, type HeadReviews, type ReviewsFromMain } from "./review-source";

/**
 * Fix runs (AI-443, ADR-0178). When every required CI check of an open agent PR has finished on
 * its head and at least one failed, one short run on the PR's branch gets the failing checks'
 * logs and fixes the cause; the executor pushes the fix only after the project's checks pass in
 * its sandbox, and the PR's checks then run on the new head.
 *
 * Caps (ADR-0028): at most `MAX_FIX_RUNS_PER_PR` fix runs per PR, one per PR head, one run per
 * ticket at a time, inside the global cap, pause, the quota reserve and the warn cap. Past the
 * cap the ticket is flagged Needs-you, once per head.
 *
 * AI-831 (ADR-0293): a failed review check is a reason too. The run gets the review's comment
 * (its findings) and fixes each finding with a test, or answers a should-fix or question with
 * evidence. Review-only fixes have their own cap (`MAX_REVIEW_FIX_RUNS_PER_PR`). A run that only
 * answered pushes nothing: the failed review checks on that head are re-run once so the review
 * reads the answers; if it still fails, Needs-you with the open findings.
 *
 * State lives on the PR's build run (`prFix`): a wanted fix that has to wait records the head
 * and why, and every dispatch tick tries those again.
 *
 * AI-974: a check delivery can be missed (a deploy mid-delivery, an earlier webhook step that
 * threw, the GitHub-limit skip), and then nothing recorded the PR as wanting a fix, so it sat red
 * in review with no fix task and no Needs-you (MEDI-16, Dec 13). An hourly fix sweep per project
 * (`maybeSweep`, started by the webhook beside the PR sweep) runs the same look on open agent PRs.
 *
 * AI-1394 (ADR-0674): a fix the platform stopped (the executor's own check run broke) gets one
 * more fix on its head once the platform works again (`platform-stops.ts`), not counted in the cap.
 *
 * AI-1391 (ADR-0708): a fix that pushed nothing for a cause a retry can cure (it only answered
 * blockers in text, or its publish job was cancelled) gets one more fix on its head, counted in
 * the cap; the task's report marks the head wanted, so the next tick starts it (`fix-no-push.ts`).
 * After GitHub's API limit it waits an hour; on a PR that moved on, the new head's checks decide.
 * AI-1449 (ADR-0725): a fix the platform failed gets the same one retry once its platform fix closed.
 *
 * AI-1529 (ADR-0765): a fix its failing tests stopped gets main merged into its PR once a later
 * merge to main changes such a test file (`main-fixed-checks.ts`); if the new head's checks still
 * fail, one more fix starts there. The PR's first such stopped fix isn't counted in the cap.
 * AI-1547 (ADR-0780): a head whose fix already ran again on a stronger model gets it too.
 *
 * AI-1518 (ADR-0762): on a PR reviewed from the default branch, the failed reviews and their text
 * come from the control plane's record, never from a check or comment its own workflow can write.
 * Those reviews can't run again on the same head, so findings a run only answered go to Andy.
 * AI-1519 (ADR-0759): once the review fixes are spent, their leftovers move to follow-up tickets.
 *
 * AI-1566: a PR that fails only what main fails too, for the same reason, waits for main's own fix
 * (`main_red`, `main-red-hold.ts`); once main is green it is merged in and the new head's checks
 * decide.
 *
 * AI-1226 (ADR-0560): the sweep also looks at a ticket's linked session PR (`linkedSessionPrs`)
 * and starts a fix there once its checks have stayed red on one head for `SESSION_FIX_AFTER_MS`.
 */

/** A check can name several PRs; each costs host reads (ADR-0028). */
export const MAX_PRS_PER_CHECK_EVENT = 3;
/** Waiting PRs one tick tries again (three host reads each, ADR-0028). */
export const MAX_FIX_PRS_PER_TICK = 10;
/** PRs one fix sweep looks at, rotating (three host reads each, ADR-0028, AI-974). */
export const MAX_FIX_SWEEP_PRS = 5;
/** One automatic fix sweep per project per instance in this window, like the PR sweep (AI-537). */
export const FIX_SWEEP_INTERVAL_MS = 60 * 60_000;
/** Session PRs one fix sweep reads (three host reads each, ADR-0028, AI-1226). */
export const MAX_FIX_SWEEP_SESSION_PRS = 5;

/** Stages with an open agent PR: in review, or back in progress for rework. */
const PR_STAGES = new Set<Stage>(["ready_for_review", "in_progress"]);

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "ci-fix-runs", ...fields }));
}

type Host = Pick<
  CodeHost,
  | "getPullRequest"
  | "listHeadChecks"
  | "listRequiredChecks"
  | "checkLog"
  | "checkAnnotations"
  | "reviewComment"
  | "rerunCheck"
  | "markReviewDeferred"
  | "listCommitsBetween"
  | "listChangedFiles"
  | "updateBranch"
>;

/** A failed head and where its reviews are read. */
type HeadLook = Look & { source: HeadReviews };

export class CiFixRuns {
  /**
   * AI-866: told when a ticket is flagged `fix_cap` with its fresh build still unspent, so
   * Autopilot can press the button once (set after construction); null: nobody listens.
   */
  onCapFlagged: ((projectId: string, ticketId: string) => Promise<unknown>) | null = null;
  /** AI-1063: file leases a spent `fix_cap` flag releases (set after construction). */
  leases: CapListeners["leases"] = null;
  /** AI-982 (ADR-0481): files leftover should-fix findings as Up next tickets; null: off. */
  deferrals: {
    create: (projectId: string, input: NewTicket) => Promise<Ticket>;
    origin: string | null; // the web app's, for ticket links in the PR comment
  } | null = null;
  /**
   * AI-1518: the kept reviews of PRs reviewed from the default branch; null: no PR is. AI-1519:
   * `overrides` records that their leftover findings moved to tickets; absent: none move.
   */
  reviewsFromMain: (ReviewsFromMain & { overrides?: StoredReviews }) | null = null;
  /** AI-1566: holds the fix of a PR that fails only what main fails too; null: none is held. */
  mainRed: Pick<MainRedHold, "holds"> | null = null;
  private readonly lastSweep = new Map<string, number>();
  private readonly sweepCursor = new Map<string, number>();
  /** AI-1226: per project, where the next sweep's session PR reads start (key order). */
  private readonly sessionCursor = new Map<string, number>();
  /**
   * AI-1226: per session PR URL, the head its `fix_cap` flag was raised on, so a flag Andy
   * dismissed isn't raised again for that head (in memory: a restart may raise it once more).
   */
  private readonly sessionCapFlagged = new Map<string, string>();

  constructor(
    private readonly tracker: WorkTracker,
    private readonly runStore: RunStore,
    private readonly runs: Pick<RunService, "startFix" | "activeCounts" | "routingOf">,
    /** Null when GitHub isn't connected: nothing is fixed. */
    private readonly host: Host | null,
    private readonly now: () => Date = () => new Date(),
    private readonly quota: QuotaStore | null = null,
  ) {}

  /**
   * A check finished on these PRs' head (the webhook, first delivery). Looks at each PR that is
   * an agent PR still at that head; the caller's copy of the project is used, so a check that
   * names no agent PR reads nothing from the stores (AI-315). AI-574: nor from the host when the
   * check's branch isn't a build agent's, or while other required checks on the head still run
   * (`checksRunning`): a fix needs every required check settled. Never throws: a failed look is
   * logged, and the next check result or dispatch tick looks again.
   */
  async checkCompleted(
    project: Project,
    check: {
      headSha: string;
      pullRequestNumbers: readonly number[];
      headBranch?: string | null | undefined;
    },
    checksRunning: ChecksRunning | null = null,
  ): Promise<void> {
    try {
      const repo = project.repos[0];
      if (!this.host || !repo) return;
      if (check.pullRequestNumbers.length === 0 || !mayBeAgentBranch(check.headBranch)) return;
      if (checksRunning && (await checksRunning())) return;
      for (const number of check.pullRequestNumbers.slice(0, MAX_PRS_PER_CHECK_EVENT)) {
        const pr = await this.host.getPullRequest(repo, number);
        if (!pr || pr.headSha !== check.headSha) continue;
        const owner = await this.buildRunOf(project, pr);
        if (owner) await this.consider(project, repo, pr, owner.run, owner.ticket);
      }
    } catch (err) {
      log("ERROR", "fix check after a check result failed", {
        projectId: project.id,
        error: String(err),
      });
    }
  }

  /** A dispatch tick after any run ends or a setting changes: PRs whose fix waits. Never throws. */
  async next(projectId: string): Promise<Run | null> {
    return this.tick(projectId, () => true);
  }

  /**
   * AI-1566: main's checks finished without a failure. Looks at the agent PRs whose fix waits for
   * main, at most `MAX_FIX_PRS_PER_TICK`; later ticks and the hourly sweep take the rest. Never throws.
   */
  async mainChecked(projectId: string): Promise<Run | null> {
    return this.tick(projectId, waitsForMain);
  }

  private async tick(projectId: string, wanted: (run: Run) => boolean): Promise<Run | null> {
    try {
      const project = await this.tracker.getProject(projectId);
      const repo = project?.repos[0];
      if (!this.host || !project || !repo) return null;
      let first: Run | null = null;
      const waiting = await waitingFixes(this.tracker, this.runStore, project, PR_STAGES);
      const due = waiting.filter((w) => wanted(w.run));
      for (const { run, ticket, headSha } of dueFixes(due, MAX_FIX_PRS_PER_TICK)) {
        const number = prNumberOf(run);
        const pr = number ? await this.host.getPullRequest(repo, number) : null;
        if (!pr || pr.headSha !== headSha) {
          // Closed or moved on: the new head's own check results decide. An answered head that
          // is gone needs no review re-run (AI-831).
          await this.setState(run, {
            wantedHeadSha: null,
            waiting: null,
            ...(headSha !== run.prFix?.wantedHeadSha ? { reviewRerunHeadSha: headSha } : {}),
          });
          continue;
        }
        const answered = headSha === run.prFix?.wantedHeadSha ? null : headSha;
        first ??= await this.consider(project, repo, pr, run, ticket, answered);
      }
      return first;
    } catch (err) {
      log("ERROR", "fix dispatch failed", { projectId, error: String(err) });
      return null;
    }
  }

  /**
   * AI-1529: main moved. Looks at the agent PRs whose last fix task failing tests stopped, at most
   * `MAX_FIX_PRS_PER_TICK`; the hourly sweep looks at the rest and at session PRs. Never throws.
   */
  async mainMoved(projectId: string): Promise<void> {
    try {
      const project = await this.tracker.getProject(projectId);
      const repo = project?.repos[0];
      if (!this.host || !project || !repo) return;
      const agent = await agentPrRuns(this.tracker, this.runStore, project, PR_STAGES);
      const stopped = agent.filter(({ run, runs }) => mayRetryOnMain(fixRunsOf(runs, run.id)));
      const first = urgentFirst(stopped, (s) => s.ticket).slice(0, MAX_FIX_PRS_PER_TICK);
      for (const { run, ticket } of first) {
        const number = prNumberOf(run);
        const pr = number ? await this.host.getPullRequest(repo, number) : null;
        if (pr) await this.consider(project, repo, pr, run, ticket);
      }
    } catch (err) {
      log("ERROR", "stopped fixes not looked at", { projectId, error: String(err) });
    }
  }

  /**
   * AI-974: the automatic trigger, at most hourly per project per instance; the webhook calls it
   * on any recorded delivery from the project, as it does the PR sweep. Never throws.
   */
  async maybeSweep(project: Project): Promise<Run | null> {
    const at = this.now().getTime();
    const last = this.lastSweep.get(project.id);
    if (last !== undefined && at - last < FIX_SWEEP_INTERVAL_MS) return null;
    this.lastSweep.set(project.id, at);
    return this.sweep(project);
  }

  /**
   * Looks at up to `MAX_FIX_SWEEP_PRS` open agent PRs, rotating through them by ticket key, with
   * the same look a finished check gets: a settled red head with no fix on it starts one (within
   * the caps), or records why it waits; a used-up cap flags Andy once per head. PRs already
   * waiting are the dispatch tick's (`next`), but for those waiting for main (AI-1566), which no
   * task's end moves. One PR's failed read is logged; the rest go on.
   * Then the session PRs linked to tickets (AI-1226, `sweepSessionPrs`).
   */
  async sweep(project: Project): Promise<Run | null> {
    const repo = project.repos[0];
    if (!this.host || !repo) return null;
    let first: Run | null = null;
    try {
      const agent = await agentPrRuns(this.tracker, this.runStore, project, PR_STAGES);
      const candidates = agent
        .filter(({ run }) => !run.prFix?.wantedHeadSha || waitsForMain(run))
        .sort((a, b) => a.ticket.key.localeCompare(b.ticket.key));
      const start = (this.sweepCursor.get(project.id) ?? 0) % Math.max(1, candidates.length);
      const count = Math.min(MAX_FIX_SWEEP_PRS, candidates.length);
      this.sweepCursor.set(project.id, start + count);
      for (const { run, ticket } of rotate(candidates, start, count)) {
        try {
          const number = prNumberOf(run);
          const pr = number ? await this.host.getPullRequest(repo, number) : null;
          if (!pr || pr.headSha === run.prFix?.capFlaggedHeadSha) continue;
          const started = await this.consider(project, repo, pr, run, ticket);
          if (started) {
            log("INFO", "fix sweep started a fix", { ticket: ticket.key, pr: pr.number });
            first ??= started;
          }
        } catch (err) {
          log("WARNING", "fix sweep look failed", { ticket: ticket.key, error: String(err) });
        }
      }
      const session = await this.sweepSessionPrs(project, repo, agent);
      first ??= session;
    } catch (err) {
      log("ERROR", "fix sweep failed", { projectId: project.id, error: String(err) });
    }
    return first;
  }

  /**
   * AI-1226: session PRs linked to a ticket in a PR stage (`linkedSessionPrs`, at most
   * `MAX_FIX_SWEEP_SESSION_PRS` reads) get the sweep's look too. They have no build run, so
   * nothing is stored: a fix that has to wait is looked at again by the next sweep. One PR's
   * failed look is logged; the rest go on.
   */
  private async sweepSessionPrs(
    project: Project,
    repo: string,
    agent: readonly { run: Run; ticket: Ticket }[],
  ): Promise<Run | null> {
    if (!this.host) return null;
    const start = this.sessionCursor.get(project.id) ?? 0;
    const { found, looked } = await linkedSessionPrs(this.tracker, this.host, {
      projectId: project.id,
      repo,
      agent,
      limit: MAX_FIX_SWEEP_SESSION_PRS,
      start,
    });
    this.sessionCursor.set(project.id, start + looked);
    let first: Run | null = null;
    for (const { ticket, pr } of found) {
      try {
        const started = await this.consider(project, repo, pr, null, ticket);
        if (started) {
          log("INFO", "fix sweep started a fix on a session PR", {
            ticket: ticket.key,
            pr: pr.number,
          });
          first ??= started;
        }
      } catch (err) {
        log("WARNING", "fix sweep look failed", { ticket: ticket.key, error: String(err) });
      }
    }
    return first;
  }

  /** AI-1065: the ladder's fix on a stalled agent PR: the sweep's look and caps, quiet to Andy. */
  async fixStalled(project: Project, ticket: Ticket): Promise<Run | null> {
    const repo = project.repos[0];
    const run = (await this.runStore.listForTicket(project.id, ticket.id)).find(
      (r) => r.step === "build" && r.status === "succeeded" && !!r.links.pullRequest,
    );
    const n = run?.branch && run.outcome === null ? prNumberOf(run) : null;
    const pr = this.host && repo && n ? await this.host.getPullRequest(repo, n) : null;
    return pr && run && repo ? this.consider(project, repo, pr, run, ticket, null, true) : null;
  }

  /**
   * Starts a fix run for the PR if its required checks failed and the caps allow. `run` is the
   * build run that opened it; null for a session's PR (AI-1226), whose fix state is read from its
   * own fix runs and nothing is stored: it waits until its checks have been red for
   * `SESSION_FIX_AFTER_MS`, a missing check or an answered head is left to its thread, and a
   * used-up cap flags the ticket once while it isn't flagged already.
   */
  private async consider(
    project: Project,
    repo: string,
    pr: PullRequest,
    run: Run | null,
    ticket: Ticket,
    /** AI-831: the answered head a tick looks at; settled without a re-run, it isn't listed again. */
    answeredHead: string | null = null,
    /** AI-1065: the repair ladder's look: nothing is raised to Andy. */
    quiet = false,
  ): Promise<Run | null> {
    const host = this.host!;
    const state = run?.prFix ?? PR_FIX_EMPTY;
    const clear = async () => {
      const settle = answeredHead === pr.headSha && state.reviewRerunHeadSha !== pr.headSha;
      if (state.wantedHeadSha || state.waiting || settle) {
        await this.setState(run, {
          wantedHeadSha: null,
          waiting: null,
          ...(settle ? { reviewRerunHeadSha: pr.headSha } : {}),
        });
      }
      return null;
    };
    const ours =
      PR_STAGES.has(ticket.stage) &&
      (run
        ? pr.state === "open" &&
          !pr.fromFork &&
          pr.intoDefaultBranch &&
          pr.headRef === run.branch &&
          pr.url === run.links.pullRequest
        : isSessionPr(pr));
    if (!ours) return clear();
    const [required, checks] = await Promise.all([
      host.listRequiredChecks(repo, pr.baseRef),
      host.listHeadChecks(repo, pr.headSha),
    ]);
    const looked = failedRequiredChecks(required, checks, this.now(), {
      headSha: pr.headSha,
      refusal: state.scanRefusal,
    });
    const { settled, failed } = looked;
    // AI-994: a fix task can't make an unrun check report; Andy is told once per head.
    if (!quiet && run) {
      await settleMissing(this.tracker, ticket, pr, looked.missing, {
        state,
        set: (patch) => this.setState(run, patch),
      });
    }
    if (!settled) return null;
    const head = { projectId: project.id, repo, pr };
    const source = await headReviewsOf(host, this.reviewsFromMain, head, looked.reviewFailed);
    if (!source) return null;
    const reviewFailed = source.failed;
    const now = this.now();
    const ticketRuns = await this.runStore.listForTicket(project.id, ticket.id);
    const preview = previewFailureOn(ticketRuns, ticket.id, pr.headSha); // AI-881: as CI
    const allFixes = fixRunsOf(ticketRuns, run?.id ?? null, run ? null : pr.url);
    const fixes = await noteMergedHead(this.runStore, allFixes, pr.headSha);
    if (failed.length === 0 && reviewFailed.length === 0 && !preview) return clear();
    // AI-1226: a session's thread gets the first SESSION_FIX_AFTER_MS of a red head to itself.
    if (!run && !redSince([...failed, ...reviewFailed], now)) return null;
    // One fix run per head: a head already tried is Andy's (its run's report flagged the ticket),
    // except one whose run only answered review findings (AI-831): its reviews run again first.
    const onHead = fixes.find((f) => f.fixRun?.headSha === pr.headSha);
    // AI-1394 (ADR-0674): except a fix the platform stopped, which runs once more on the head
    // once the platform works again.
    const platformStop = onHead ? fixRetryWanted(fixes, pr.headSha) : null;
    // AI-1391 (ADR-0708): or one that pushed nothing for a cause a retry can cure, once.
    const noPush = noPushRetryWanted(fixes, pr.headSha);
    const retry =
      noPush !== null ||
      (platformStop !== null && (await platformHealedFor(this.runStore, platformStop, now)));
    // AI-1529: main fixed the tests that stopped it: its one retry runs with main merged in.
    const due = await mainRetryDue(host, repo, pr, fixes);
    if (due) {
      const verdict = await this.mayStart(project, ticketRuns);
      if (verdict !== "start") {
        await this.wait(run, ticket, state, pr.headSha, verdict);
        return null;
      }
      const { tracker, runStore } = this;
      const deps = { host, tracker, runStore, now: this.now };
      await mergeFixedMain(deps, { repo, pr, ticket, ...due });
      return clear();
    }
    if (onHead && !retry) {
      if (!run) return null;
      if (onHead.fixRun?.outcome === "answered" && reviewFailed.length > 0) {
        await this.afterAnswers({ repo, pr, run, ticket, reviewFailed, source }, state, onHead);
        return null;
      }
      // Answered, and the reviews pass now (or Andy accepted them): nothing to re-run.
      if (onHead.fixRun?.outcome === "answered" && state.reviewRerunHeadSha !== pr.headSha) {
        await this.setState(run, { reviewRerunHeadSha: pr.headSha });
      }
      return clear();
    }
    // AI-1566: main fails the same checks for the same reason, so its own fix comes first.
    if (this.mainRed && reviewFailed.length === 0 && !preview) {
      const wait = () => this.wait(run, ticket, state, pr.headSha, "main_red");
      const look = { project, repo, pr, run, ticket, required, failed, state, wait, clear };
      if (await this.mainRed.holds(look)) return null;
    }
    // Review findings a run can act on: this head's failed verdict.
    const reviews: ReviewFindings[] = [];
    for (const check of reviewFailed) {
      const comment = await this.readReview(source, check.name);
      if (comment && reviewHasFindings(comment, pr.headSha)) {
        reviews.push({ name: check.name, comment });
      }
    }
    if (failed.length === 0 && reviews.length === 0 && !preview) return clear();
    const names = [
      ...failed.slice(0, FIX_LIMITS.checks).map((c) => c.name),
      ...(preview ? [preview.name] : []),
      ...reviews.map((r) => r.name),
    ];
    // CI fixes (a failed preview check among them) and review-only fixes have their own caps.
    const reviewOnly = failed.length === 0 && !preview;
    const { used, cap } = fixCapUse(fixes, reviewOnly);
    if (used >= cap) {
      if (quiet || state.capFlaggedHeadSha === pr.headSha) return null;
      if (!run && (ticket.needsAttention || this.sessionCapFlagged.get(pr.url) === pr.headSha)) {
        return null;
      }
      // AI-982: review findings alone may become follow-up tickets instead of a stop for Andy.
      const deferred =
        reviewOnly && run ? await this.defer({ repo, pr, run, ticket, reviewFailed, source }) : "";
      if (deferred === true) return null;
      const findings = previewFailureLine(preview) + findingsLine(reviews) + deferred;
      await this.flagCap(run, ticket, state, pr, {
        number: pr.number,
        names,
        findings,
        fixes,
        reviewOnly,
      });
      return null;
    }
    // AI-1391: a retry now would hit the same GitHub limit; a tick is queued for when it's over.
    if (noPush && (noPushHeldUntil(noPush)?.getTime() ?? 0) > now.getTime()) {
      await this.wait(run, ticket, state, pr.headSha, "github_limit");
      return null;
    }
    const verdict = await this.mayStart(project, ticketRuns);
    if (verdict !== "start") {
      await this.wait(run, ticket, state, pr.headSha, verdict);
      return null;
    }
    const failures: FailedCheck[] = [];
    for (const check of failed.slice(0, FIX_LIMITS.checks)) {
      const read = { repo, required, maxChars: FIX_LIMITS.logChars };
      failures.push(await failedCheckOf(host, check, read));
    }
    if (preview) failures.push(preview);
    try {
      const started = await this.runs.startFix(
        project.id,
        ticket.id,
        {
          buildRunId: run?.id ?? null,
          pullRequest: run ? run.links.pullRequest! : pr.url,
          number: pr.number,
          branch: pr.headRef,
          headSha: pr.headSha,
          afterNoPush: noPush?.id ?? null,
        },
        failures,
        reviews,
      );
      await this.setState(run, { wantedHeadSha: null, waiting: null });
      log("INFO", "fix started", {
        ticket: ticket.key,
        pr: pr.number,
        runId: started.id,
        names,
        retry,
      });
      return started;
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      // run_limit: another start took the last slot or the ticket meanwhile; it stays wanted.
      const reason: FixWaitReason =
        err.code === "run_limit"
          ? /ticket|already/.test(err.message)
            ? "ticket_busy"
            : "global_cap"
          : "builds_off";
      log("WARNING", "fix not started", { ticket: ticket.key, reason: err.message });
      await this.wait(run, ticket, state, pr.headSha, reason);
      return null;
    }
  }

  /** Whether the caps let a fix start now (`mayFix`), or why it waits. */
  private async mayStart(project: Project, ticketRuns: readonly Run[]) {
    // The caller's project may be a cached copy: pause and Builds are read fresh before a start.
    const fresh = (await this.tracker.getProject(project.id)) ?? project;
    const now = this.now();
    return mayFix(fresh, {
      globalActive: (await this.runs.activeCounts(project.id)).global,
      quotaLevel: await this.quotaLevel(project.id),
      ticketBusy: ticketRuns.some((r) => isInFlight(r, now)),
    });
  }

  /** Records why the PR's fix waits (once per change). */
  private async wait(
    run: Run | null,
    ticket: Ticket,
    state: PrFixState,
    headSha: string,
    reason: FixWaitReason,
  ): Promise<void> {
    if (state.wantedHeadSha === headSha && state.waiting === reason) return;
    log("INFO", "fix waits", { ticket: ticket.key, reason });
    // A session's PR stores nothing: the next sweep looks again (AI-1226).
    await this.setState(run, { wantedHeadSha: headSha, waiting: reason });
  }

  /** The cap is used up and the checks still fail: Needs-you, once per head (AI-996: its note). */
  private async flagCap(
    run: Run | null,
    ticket: Ticket,
    state: PrFixState,
    pr: PullRequest,
    note: Omit<FixCapNoteInput, "spent" | "behind">,
  ): Promise<void> {
    if (state.capFlaggedHeadSha === pr.headSha) return;
    await this.setState(run, { wantedHeadSha: null, waiting: null, capFlaggedHeadSha: pr.headSha });
    if (!run) this.sessionCapFlagged.set(pr.url, pr.headSha);
    // AI-1226: a session's PR isn't the agent's to rebuild: no fresh build, no lease release.
    const listeners = run ? this : { onCapFlagged: null, leases: null };
    const words = (spent: boolean, behind: string) => fixCapNote({ ...note, spent, behind });
    await flagFixCap(this.tracker, ticket, words, listeners);
  }

  /**
   * A fix run answered this head's review findings without a change (AI-831): re-run the failed
   * review checks once so they read the answers. A review that finished after the answers and
   * still fails goes to Andy with its open findings, once per head.
   */
  private async afterAnswers(look: HeadLook, state: PrFixState, answered: Run): Promise<void> {
    const { repo, pr, run, ticket, reviewFailed } = look;
    if (state.capFlaggedHeadSha === pr.headSha) return;
    const answeredAt = Date.parse(answered.endedAt ?? "");
    const fresh = reviewFailed.filter((c) => Date.parse(c.completedAt ?? "") > answeredAt);
    let refused = false;
    if (state.reviewRerunHeadSha !== pr.headSha) {
      let started = 0;
      const stale = reviewFailed.filter((c) => !fresh.includes(c));
      for (const check of stale) {
        const ok =
          check.id != null &&
          !!this.host &&
          (await this.host.rerunCheck(repo, check.id).catch(() => false));
        if (ok) started++;
        log("INFO", "review re-run after answers", { ticket: ticket.key, check: check.name, ok });
      }
      await this.setState(run, { reviewRerunHeadSha: pr.headSha });
      // A review the host refused to re-run would never read the answers: Andy's now.
      refused = started < stale.length;
      if (!refused && started > 0) return;
    }
    // Every failed review must have run after the answers; an older verdict waits for its re-run.
    if (!refused && fresh.length < reviewFailed.length) return;
    await this.flagAnswered(look, refused);
  }

  /** The answered head's reviews still fail: deferred (AI-982) or Andy's, once per head. */
  private async flagAnswered(look: HeadLook, refused: boolean): Promise<void> {
    const { pr, run, ticket, reviewFailed, source } = look;
    // A review from the default branch can't read the answers on this commit: refused is its rule.
    const deferred = refused && !source.fromMain ? "" : await this.defer(look, true);
    if (deferred === true) return;
    const reviews: ReviewFindings[] = [];
    for (const check of reviewFailed) {
      const comment = await this.readReview(source, check.name);
      if (comment) reviews.push({ name: check.name, comment });
    }
    await this.setState(run, { wantedHeadSha: null, waiting: null, capFlaggedHeadSha: pr.headSha });
    const what = refused
      ? "the review checks couldn't be re-run to read them"
      : "the review still fails after reading them";
    await flagFixCap(
      this.tracker,
      ticket,
      (_spent, behind) =>
        `the fix task answered the review findings on PR #${pr.number}, but ${what}.${behind}${findingsLine(reviews)}${deferred} No more fix tasks start for this head.`,
      this,
    );
  }

  /**
   * AI-982: `deferLeftovers` once the review fix tasks are spent (`answered`: count them first).
   * True when moved or under way; else why not, for Andy's note ("" when off). A review from the
   * default branch: `deferFromMain`, since no label passes it (AI-1519).
   */
  private async defer({ source, ...look }: HeadLook, answered = false): Promise<true | string> {
    const { run, ticket } = look;
    if (!this.deferrals || !this.host) return "";
    if (answered) {
      const fixes = fixRunsOf(
        await this.runStore.listForTicket(ticket.projectId, ticket.id),
        run.id,
      );
      if (fixCapUse(fixes, true).used < MAX_REVIEW_FIX_RUNS_PER_PR) return "";
    }
    const input = this.deferralInput(look, this.deferrals, this.host);
    if (source.fromMain) {
      const stored = this.reviewsFromMain?.overrides;
      return stored ? deferFromMain(stored, input) : "";
    }
    return deferLeftovers({
      ...input,
      readReview: (check) => this.readReview(source, check),
    });
  }

  private deferralInput(
    look: Look,
    deferrals: NonNullable<CiFixRuns["deferrals"]>,
    host: Host,
  ): Omit<DeferralInput, "readReview"> {
    const { run } = look;
    return {
      ...deferrals,
      ...look,
      host,
      tracker: this.tracker,
      now: this.now,
      state: run.prFix ?? PR_FIX_EMPTY,
      stored: async () => (await this.runStore.get(run.id))?.prFix ?? null,
      setState: (patch) => this.setState(run, patch),
    };
  }

  /** The review's text, or null when it can't be read (logged). */
  private async readReview(source: HeadReviews, check: string): Promise<string | null> {
    return source.read(check, FIX_LIMITS.reviewChars).catch((err: unknown) => {
      log("WARNING", "review comment not read", { check, error: String(err) });
      return null;
    });
  }

  /** The build run that owns this PR and its ticket, or null (human PRs, forks, look-alikes). */
  private async buildRunOf(
    project: Project,
    pr: PullRequest,
  ): Promise<{ run: Run; ticket: Ticket } | null> {
    const m = AGENT_BRANCH.exec(pr.headRef);
    if (!m || pr.fromFork) return null;
    const run = await this.runStore.get(m[2]!);
    if (
      !run?.ticketId ||
      run.projectId !== project.id ||
      run.step !== "build" ||
      run.status !== "succeeded" ||
      run.outcome !== null ||
      run.branch !== pr.headRef ||
      run.links.pullRequest !== pr.url
    ) {
      return null;
    }
    const ticket = await this.tracker.getTicket(run.projectId, run.ticketId);
    return ticket && ticket.key === m[1] ? { run, ticket } : null;
  }

  private async setState(run: Run | null, patch: Partial<PrFixState>): Promise<void> {
    if (!run) return; // a session's PR: nothing is stored (AI-1226)
    // Read the latest copy: the gate and the sync dispatcher write the same document.
    const current = (await this.runStore.get(run.id)) ?? run;
    await this.runStore.update(run.id, { prFix: { ...PR_FIX_EMPTY, ...current.prFix, ...patch } }, [
      "succeeded",
    ]);
  }

  private async quotaLevel(projectId: string): Promise<QuotaLevel> {
    return syncFixQuotaLevel(this.quota, await this.runs.routingOf(projectId), this.now());
  }
}
