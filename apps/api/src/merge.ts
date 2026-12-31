import {
  InMemoryMergeQueueStore,
  notFound,
  type CodeHost,
  type EventActor,
  type GateReason,
  type MergeQueueEntry,
  type Project,
  type PullRequest,
  type ReviewFindingSource,
  type RunStore,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  DomainError,
  MergeQueue,
  baselineBranch,
  withOwnerFiles,
  effectiveMergeMode,
  assessChecks,
  queueStateOf,
  mergeVerdict,
  openFindingsFor,
  isOwner,
  requireCan,
  mainFactsFor,
  prFacts,
  upToDateFor,
  type QueueJudgement,
  type QueueMergeResult,
  systemReasonOf,
  queueTicketFacts,
} from "@andy/domain";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import { baselineHold, mayMergeNext, type Asker, type ReleaseMatcher } from "./merge-baseline";
import { deferralOf } from "./merge-deferral";
import type { MergePrResult } from "./merge-result";
import { judgedTicketOf, mergeRecord, modeOf, recordedTicketOf } from "./merge-record";
import {
  UNOWNED_CONFLICT,
  UnownedMergeCap,
  autoMerges,
  none,
  offerDecision,
  offerable,
  unownedSubject,
  type AutoOffer,
} from "./merge-unowned";

/**
 * MCP `merge_pr` (AI-220, ADR-0124): a coordinator session asks the control plane to merge one
 * session PR. The control plane reads the facts from the code host, runs `mergeVerdict` under the
 * ticket's mode (the project's, or a stricter epic or ticket override), and either squash-merges
 * with the App's identity pinned to the assessed head (the same `mergePullRequest` call the gate
 * makes) or answers `wait` with every reason. Never PR text: the description's first line only
 * selects a ticket of this project, as it does for ticket moves.
 *
 * A PR that is clean, or clean but behind, goes into the repo's merge queue (AI-110: M5.18:
 * Merge queue per repo, ADR-0150), shared with the gate and leased across instances: only the
 * queue's head merges, after a sync round when it was behind, re-judged on the latest default
 * branch and pinned to the judged head. The call answers `merged`, or `queued` with its place;
 * the queue merges it later from webhooks, and records that on the ticket.
 *
 * AI-388 (ADR-0157): the web app's Merge button calls the same `merge` with `ownerApproval`. Only
 * Andy's browser sign-in reaches that route (the MCP grant can't), so his click waives what the
 * mode keeps for him, pinned to the PR's own diff: a later head keeps the approval only while
 * that diff is the same (a sync of the default branch), never after a new change. MCP `merge_pr`
 * never passes it.
 */

/** ADR-0028: `merge_pr` calls per project per hour, per instance (max 2 instances). */
export const MERGE_PR_HOURLY_CAP = 30;
const HOUR_MS = 60 * 60 * 1000;

/**
 * ADR-0223 (AI-614): automatic offers of session PRs per project per hour, per instance. Each
 * costs a few GitHub reads; a webhook for every finished check could otherwise spend the App's
 * hourly quota (AI-573).
 */
export const AUTO_OFFER_HOURLY_CAP = 60;

/** The actor an automatic offer queues as (ADR-0223): the project's all-clean mode, not a caller. */
const AUTO_ACTOR = "system";

/** Build agents' branches: the gate merges those PRs (ADR-0124), never `merge_pr`. */
const AGENT_BRANCH = /^agent\//;

/** AI-853: the sync tasks' side of a queued conflict (`SyncRuns.resolveQueuedConflict`). */
export interface ConflictResolver {
  /** `since`: when the PR joined the queue; a task already run since then isn't tried again. */
  resolveQueuedConflict(
    project: Project,
    ticket: Ticket,
    pr: PullRequest,
    since: string,
  ): Promise<boolean>;
  /** True while the PR's update-from-main task still runs (its report flags Andy if it stops). */
  conflictTaskRunning(project: Project, ticket: Ticket, pr: PullRequest): Promise<boolean>;
}

/** AI-853: the drop note's addition while the PR's update-from-main task still runs. */
const STILL_RESOLVING =
  "an update-from-main task is still resolving its conflict, and if it stops the ticket moves to Needs you with the conflicting files";

/** How a merge was asked for. */
export interface MergeOptions {
  /** AI-388: Andy's click in the web app; set only by the owner route, never over MCP. */
  ownerApproval?: boolean;
}

/** The ineligible reason when a queued PR's diff isn't the one Andy approved. */
export const APPROVAL_STALE =
  "owner_approval_stale: the PR's own changes differ from the diff Andy approved; click Merge again";

export interface MergePrInput {
  projectId: string;
  repo: string;
  number: number;
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "merge-pr", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 2000);

/** Who asked for a queued merge, as a ticket note says it (AI-505): the owner is "you". */
export function askedBy(actor: string): string {
  return isOwner(actor) ? "you" : actor;
}

export class PullRequestMerger {
  private readonly limiters = new Map<string, FixedWindowLimiter>();
  private readonly autoLimiters = new Map<string, FixedWindowLimiter>();
  /** AI-992 (ADR-0116): automatic merges of PRs no ticket names, per project per day. */
  private readonly unownedCap = new UnownedMergeCap(() => this.now());
  private readonly queue: MergeQueue | null;
  /**
   * AI-853: starts the update-from-main task for a queued PR's conflict (the sync tasks). Null
   * until wired: a conflict drops the PR to Andy at once, as before.
   */
  private conflicts: ConflictResolver | null = null;
  /** AI-1235: build runs, so a build PR's review deferral counts here as in the gate. */
  private runs: Pick<RunStore, "get"> | null = null;
  /** AI-1432: says on an update PR whether it matches the release; set once at startup. */
  releases: ReleaseMatcher | null = null;

  constructor(
    private readonly tracker: WorkTracker,
    /** Null until GitHub is connected: every call is refused. */
    private readonly host: CodeHost | null,
    private readonly findings: ReviewFindingSource | null,
    private readonly now: () => Date = () => new Date(),
    /**
     * The merge queue shared with the gate (AI-110). Null: a queue of this merger's own, in
     * memory, which serialises one process only (tests); the API passes the shared one.
     */
    queue: MergeQueue | null = null,
  ) {
    this.queue = queue ?? (host ? new MergeQueue(new InMemoryMergeQueueStore(), host, now) : null);
    this.queue?.register("merge_pr", {
      judge: (repo, entry) => this.judgeQueued(repo, entry),
      merge: (repo, entry, headSha) => this.mergeQueued(repo, entry, headSha),
      requestSync: (repo, entry, headSha) => this.syncQueued(repo, entry, headSha),
      needsYou: (repo, entry, reason, flag, note) =>
        this.queueNeedsYou(repo, entry, reason, flag, note),
    });
  }

  /** AI-1235: wires the build runs in, once at startup; returns this merger. */
  readDeferralsFrom(runs: Pick<RunStore, "get">): this {
    this.runs = runs;
    return this;
  }

  /** AI-853: wires the sync tasks in, once at startup; returns this merger. */
  resolveConflictsWith(resolver: ConflictResolver): this {
    this.conflicts = resolver;
    return this;
  }

  /**
   * The verdict `merge` would reach for a session PR, without merging, queueing or counting
   * against the hourly cap (AI-549: what an in-review card waits on). Null when the PR isn't open,
   * isn't a session's, or the project or host is missing. The caller caps and caches the reads.
   */
  async judge(projectId: string, repo: string, number: number) {
    if (!this.host) return null;
    const project = await this.tracker.getProject(projectId);
    const own = project?.repos.find((r) => r.toLowerCase() === repo.toLowerCase());
    if (!project || !own) return null;
    const pr = await this.host.getPullRequest(own, number);
    if (!pr || pr.state !== "open" || AGENT_BRANCH.test(pr.headRef)) return null;
    const { result } = await this.evaluate(project, own, pr);
    return {
      verdict: result.verdict,
      reasons: result.reasons,
      gateReasons: result.gateReasons,
      mode: result.mode,
    };
  }

  /**
   * ADR-0223 (AI-614): a session PR that is clean under merge mode `all-clean` joins the repo's
   * merge queue on its own, with no `merge_pr` call; its session no longer has to wake to merge
   * it. Only under `all-clean` (the project's, and the ticket's after any stricter override):
   * every other mode leaves session PRs to `merge_pr` and Andy, as before. Kept kinds never pass
   * the verdict, so they still wait for Andy. Capped per project per hour; a refusal or a failed
   * read is logged, never thrown: the next event offers it again.
   */
  async autoOffer(project: Project, repo: string, number: number): Promise<AutoOffer["result"]> {
    return (await this.offer(project, repo, number)).result;
  }

  /**
   * `autoOffer`, with the owner-merge files that keep a clean PR naming no ticket for Andy
   * (AI-992: `andys_merge`, which the unowned PR sweep flags on its owner ticket). Such a PR,
   * judged through its owner ticket, joins under `low-risk` as well as `all-clean` (ADR-0485,
   * ADR-0116); a ticket's session PR only under `all-clean`. Never under `manual`.
   */
  async offer(project: Project, repo: string, number: number): Promise<AutoOffer> {
    if (!this.host || !this.queue) return none("skipped");
    // Cheap first: a ticket override can only be stricter, so no read unless the project allows it.
    if (effectiveMergeMode(project) === "manual") return none("skipped");
    const own = project.repos.find((r) => r.toLowerCase() === repo.toLowerCase());
    if (!own) return none("skipped");
    if (!this.limiter(this.autoLimiters, project.id, AUTO_OFFER_HOURLY_CAP).tryTake()) {
      log("WARNING", "auto offer cap reached", { projectId: project.id, repo: own, pr: number });
      return none("capped");
    }
    try {
      const pr = await this.host.getPullRequest(own, number);
      if (!pr || !offerable(project, pr)) return none("skipped");
      const judged = await this.evaluate(project, own, pr);
      const decided = offerDecision(judged, this.unownedCap.full(project.id));
      if (decided !== "offer") return decided;
      const offered = await this.queue.offer(own, {
        projectId: project.id,
        number: pr.number,
        kind: "merge_pr",
        actor: AUTO_ACTOR,
        headSha: pr.headSha,
        ticket: queueTicketFacts(judged.ticket),
      });
      log("INFO", "auto offer", {
        projectId: project.id,
        repo: own,
        pr: pr.number,
        headSha: pr.headSha,
        result: offered.result,
      });
      return none(offered.result);
    } catch (err) {
      log("WARNING", "auto offer failed", {
        projectId: project.id,
        repo: own,
        pr: number,
        error: errorText(err),
      });
      return none("skipped");
    }
  }

  async merge(
    input: MergePrInput,
    actor: EventActor,
    options: MergeOptions = {},
  ): Promise<MergePrResult> {
    const ownerApproval = options.ownerApproval === true;
    requireCan(actor, "merge_pr", input.projectId);
    const project = await this.tracker.getProject(input.projectId);
    if (!project) throw notFound("project", input.projectId);
    const repo = project.repos.find((r) => r.toLowerCase() === input.repo.toLowerCase());
    if (!repo) {
      throw new DomainError(
        "invalid_repo",
        `${input.repo} is not a repo of project ${project.key}`,
      );
    }
    this.takeCall(project);
    if (!this.host || !this.queue) {
      throw new DomainError("code_host_unavailable", "GitHub is not connected");
    }

    const pr = await this.host.getPullRequest(repo, input.number);
    if (!pr) throw notFound("pull request", `${repo}#${input.number}`);
    if (pr.state !== "open") {
      throw new DomainError("invalid_field", `PR #${pr.number} is ${pr.state}, not open`);
    }
    // Andy's click may merge a build agent's PR the gate left for him (Merges waiting, AI-218).
    if (AGENT_BRANCH.test(pr.headRef) && !ownerApproval) {
      throw new DomainError(
        "invalid_field",
        `PR #${pr.number} is a build agent's PR: the merge check merges it by the merge mode`,
      );
    }
    const approvedDiff = ownerApproval ? await this.approvedDiffOf(repo, pr) : null;
    const judged = await this.evaluate(project, repo, pr, ownerApproval ? "owner" : "caller");
    const base = {
      projectId: project.id,
      repo,
      pr: pr.number,
      headSha: pr.headSha,
      actor,
      ownerApproval,
    };
    log("INFO", "merge_pr verdict", {
      ...base,
      mode: judged.result.mode,
      ...judged.verdict,
      gateReasons: judged.result.gateReasons,
      queueState: judged.state,
    });
    // Held (main is red, AI-382): queued, it merges once main is green without another call.
    if (judged.state !== "merge" && judged.state !== "behind" && judged.state !== "held") {
      return judged.result;
    }

    // AI-110: the merge queue merges it when it is the repo's head and clean on the latest main.
    const offered = await this.queue.offer(repo, {
      projectId: project.id,
      number: pr.number,
      kind: "merge_pr",
      actor,
      headSha: pr.headSha,
      ticket: queueTicketFacts(judged.ticket),
      ...(approvedDiff ? { approval: { by: "owner" as const, diff: approvedDiff } } : {}),
    });
    if (offered.result === "merged") {
      return {
        ...judged.result,
        headSha: offered.headSha,
        verdict: "merge",
        reasons: [],
        merged: true,
        mergeSha: offered.sha,
      };
    }
    if (offered.result === "dropped") {
      return { ...judged.result, queueNote: `dropped from the merge queue: ${offered.reason}` };
    }
    return {
      ...judged.result,
      queued: true,
      queuePosition: offered.position,
      queueNote: offered.reason,
    };
  }

  /**
   * AI-388: the queue syncs its head itself, merging the default branch in with the App's identity
   * pinned to `headSha`.
   * Bounded by the queue's caps: one sync per head, three per PR. A moved head waits for its event.
   */
  private async syncQueued(
    repo: string,
    entry: MergeQueueEntry,
    headSha: string,
  ): Promise<void | "conflict"> {
    const result = await this.host!.updateBranch(repo, entry.number, headSha);
    log(result === "conflict" ? "WARNING" : "INFO", "merge_pr sync", {
      repo,
      pr: entry.number,
      headSha,
      result,
    });
    if (result !== "conflict") return;
    // AI-853: one agent task resolves the conflict on the PR's branch first; the PR stays queued
    // (parked on that update) and merges once the resolved head is clean. Andy gets it only when
    // no task can run, or when the task stops (its report flags the ticket with the files).
    return (await this.resolveByAgent(repo, entry, headSha)) ? undefined : "conflict";
  }

  /** True when an update-from-main task runs for the queued PR's conflict (AI-853). */
  private async resolveByAgent(
    repo: string,
    entry: MergeQueueEntry,
    headSha: string,
  ): Promise<boolean> {
    if (!this.conflicts) return false;
    const found = await this.queuedPr(repo, entry);
    if ("gone" in found || found.pr.headSha !== headSha) return false;
    const { named: ticket } = await judgedTicketOf(this.tracker, found.project, found.pr);
    if (!ticket) return false;
    const resolving = await this.conflicts.resolveQueuedConflict(
      found.project,
      ticket,
      found.pr,
      entry.enqueuedAt,
    );
    log(resolving ? "INFO" : "WARNING", "merge_pr conflict to agent task", {
      repo,
      pr: entry.number,
      headSha,
      ticket: ticket.key,
      resolving,
    });
    return resolving;
  }

  /** ADR-0028: refuses past the hourly cap; every call counts, waits included. */
  private takeCall(project: Project): void {
    if (this.limiter(this.limiters, project.id, MERGE_PR_HOURLY_CAP).tryTake()) return;
    log("WARNING", "merge_pr cap reached", { projectId: project.id });
    throw new DomainError(
      "rate_limited",
      `merge_pr is capped at ${MERGE_PR_HOURLY_CAP} calls per project per hour; try again later`,
    );
  }

  private limiter(map: Map<string, FixedWindowLimiter>, projectId: string, cap: number) {
    let limiter = map.get(projectId);
    if (!limiter) {
      limiter = new FixedWindowLimiter(cap, HOUR_MS, () => this.now().getTime());
      map.set(projectId, limiter);
    }
    return limiter;
  }

  /**
   * The PR's own diff Andy's click approves (AI-388). Refused when the host can't show all of it
   * (the approval couldn't be pinned), or when the head moved while it was read.
   */
  private async approvedDiffOf(repo: string, pr: PullRequest): Promise<string> {
    const digest = await this.host!.diffDigest(repo, pr.number);
    if (!digest) {
      throw new DomainError(
        "invalid_field",
        `PR #${pr.number}'s diff can't be read in full (binary or very large files), so a merge from here can't be pinned to what you approved: merge it in GitHub`,
      );
    }
    const again = await this.host!.getPullRequest(repo, pr.number);
    if (again?.headSha !== pr.headSha) {
      throw new DomainError(
        "invalid_field",
        `PR #${pr.number} changed while it was read: try again`,
      );
    }
    return digest;
  }

  /**
   * The verdict for the PR's head, judged on the default branch's current tip. `by`: who asked for
   * the merge, whose clean PR the queue takes whatever the mode merges on its own; null: no one.
   */
  private async evaluate(project: Project, repo: string, pr: PullRequest, by: Asker = null) {
    const host = this.host!;
    const { named, ticket } = await judgedTicketOf(this.tracker, project, pr);
    const [files, required, checks, baseSha, deferral] = await Promise.all([
      host.listChangedFiles(repo, pr.number),
      host.listRequiredChecks(repo, pr.baseRef),
      host.listHeadChecks(repo, pr.headSha),
      host.branchSha(repo, pr.baseRef),
      deferralOf(this.runs, this.tracker, project, pr),
    ]);
    const gateReasons: GateReason[] = [
      ...(pr.draft ? (["draft"] as const) : []),
      ...(pr.intoDefaultBranch ? [] : (["not_default_branch"] as const)),
      // AI-1235: the gate's rule, so the Merge button and the gate agree on a deferred review.
      ...assessChecks(required, checks, this.now(), { deferral, headSha: pr.headSha }).reasons,
    ];
    const fork = pr.fromFork ? ["from_fork"] : [];
    // AI-978 (ADR-0372): a ticketless baseline update PR the App alone wrote; null otherwise.
    const at = { project, repo, pr, files, baseSha };
    const baseline = ticket ? null : await baselineHold(host, at, this.releases);
    // AI-992 (ADR-0485): any other PR naming no ticket is judged through its owner ticket.
    const { owner, hold } =
      ticket || baseline
        ? { owner: null, hold: null }
        : await unownedSubject({ host, tracker: this.tracker }, project, repo, pr, {
            checks,
            closed: named,
          });
    if (hold?.checks && !gateReasons.includes(hold.checks)) gateReasons.push(hold.checks);
    const subject = ticket ?? owner ?? named; // AI-1266: a closed one, with no follow-up yet
    const mode = await modeOf(this.tracker, project, subject);
    const judgedVerdict = mergeVerdict(
      {
        gateClean: gateReasons.length === 0 && fork.length === 0,
        files,
        ...prFacts(pr), // labels and conflicts (AI-607: only a conflict waits, not being behind)
        upToDate: await upToDateFor(host, repo, pr, baseSha, "merge-pr"),
        // AI-1235 (ADR-0481): should-fix findings moved to follow-up tickets on this head, as the gate.
        openFindings: await openFindingsFor(
          this.findings,
          project.id,
          repo,
          { ...pr, deferred: deferral?.headSha === pr.headSha && deferral.tickets.length > 0 },
          "merge-pr",
        ),
        readyForReview: subject?.stage === "ready_for_review" || baseline !== null,
        // ADR-0659: on Autopilot only the short kept list holds it.
        autopilot: project.autopilot === true,
        ...(hold ? { outsideBotClass: hold.outsideBotClass, npmClass: hold.npmClass } : {}),
        // AI-596 (ADR-0219): main's checks, and whether this head fixes a red main.
        ...(await mainFactsFor(host, repo, pr, baseSha, { required, checks }, "merge-pr")),
      },
      mode,
      { ownerApproval: by === "owner" },
    );
    const verdict = baseline
      ? withOwnerFiles(judgedVerdict, baseline, by === "owner")
      : judgedVerdict;
    const allGateReasons = [...gateReasons, ...fork];
    const state = queueStateOf(verdict, allGateReasons);
    // AI-1432: an edited description re-runs a required check, so not while the queue may merge it.
    await this.releases?.say(repo, pr, mayMergeNext({ state, by, mode, owned: owner !== null }));
    const result: MergePrResult = {
      repo,
      number: pr.number,
      url: pr.url,
      headSha: pr.headSha,
      ticket: subject?.key ?? null,
      mode,
      verdict: verdict.verdict,
      reasons: verdict.reasons,
      gateReasons: allGateReasons,
      keptFiles: verdict.keptFiles,
      highRiskFiles: verdict.highRiskFiles,
      merged: false,
      mergeSha: null,
      queued: false,
      queuePosition: null,
      queueNote: null,
    };
    return {
      result,
      verdict,
      baseSha,
      state,
      ticket: subject,
      baseline: baseline !== null,
      owned: owner !== null,
    };
  }

  /** The queue's judge for a session PR: the same verdict as a call. */
  private async judgeQueued(repo: string, entry: MergeQueueEntry): Promise<QueueJudgement> {
    const found = await this.queuedPr(repo, entry);
    if ("gone" in found) return { state: "gone", detail: found.gone };
    const { project, pr } = found;
    // AI-388: Andy's approval covers this head only while the PR's own diff is the one he approved.
    let ownerApproval = false;
    if (entry.approval === "owner") {
      const digest = await this.host!.diffDigest(repo, pr.number);
      if (!digest || digest !== entry.approvedDiff) {
        log("WARNING", "merge_pr owner approval stale", {
          repo,
          pr: pr.number,
          headSha: pr.headSha,
        });
        return { state: "ineligible", headSha: pr.headSha, reasons: [APPROVAL_STALE] };
      }
      ownerApproval = true;
    }
    const judged = await this.evaluate(project, repo, pr, ownerApproval ? "owner" : "caller");
    // ADR-0223: an automatic entry stands only while its mode still merges it on its own.
    if (isAuto(entry) && !autoMerges(judged.result.mode, judged.owned)) {
      return { state: "ineligible", headSha: pr.headSha, reasons: [NOT_ALL_CLEAN] };
    }
    // AI-992: the queue never updates a bot's or the App's branch; the bot rebases its own PR.
    if (judged.owned && judged.state === "behind") {
      return { state: "ineligible", headSha: pr.headSha, reasons: [UNOWNED_CONFLICT] };
    }
    const reasons = [...judged.verdict.reasons, ...judged.result.gateReasons];
    if (judged.state === "merge") {
      return {
        state: "merge",
        headSha: pr.headSha,
        baseRef: pr.baseRef,
        baseSha: judged.baseSha!,
        fixesMainRed: judged.verdict.fixesMainRed,
      };
    }
    if (judged.state === "behind") return { state: "behind", headSha: pr.headSha };
    if (judged.state === "held") {
      return {
        state: "held",
        headSha: pr.headSha,
        checks: judged.verdict.mainRedChecks,
        mainSha: judged.baseSha,
      };
    }
    return {
      state: judged.state,
      headSha: pr.headSha,
      reasons,
      fixesMainRed: judged.verdict.fixesMainRed,
    };
  }

  /**
   * The queue's merge of its head: the App's squash merge pinned to `headSha`, recorded on the
   * PR's ticket with who asked (ADR-0124 "Record").
   */
  private async mergeQueued(
    repo: string,
    entry: MergeQueueEntry,
    headSha: string,
  ): Promise<QueueMergeResult> {
    const found = await this.queuedPr(repo, entry);
    if ("gone" in found) return { merged: false, error: found.gone };
    const { project, pr } = found;
    if (pr.headSha !== headSha) return { merged: false, error: "head moved" };
    const actor = entry.enqueuedBy;
    const { ticket, owned } = await recordedTicketOf(this.tracker, project, repo, pr);
    const mode = await modeOf(this.tracker, project, ticket);
    // The caller is checked again at merge time: a queued merge runs later, from a webhook. An
    // automatic entry (ADR-0223) has no caller: its authority is the all-clean mode, checked again.
    try {
      if (isAuto(entry)) {
        // AI-978: a ticketless entry is a baseline update PR; the judge just found it the App's
        // alone at this head, and the merge is pinned to it.
        const baseline = !owned && baselineBranch(pr.headRef)?.kind === "update";
        if (!(ticket || baseline) || !autoMerges(mode, owned)) throw new Error(NOT_ALL_CLEAN);
        if (owned) this.unownedCap.claim(project.id); // ADR-0116's daily cap
      } else {
        requireCan(actor, "merge_pr", project.id);
      }
    } catch (err) {
      const error = `${actor} may no longer merge: ${errorText(err)}`;
      log("WARNING", "merge_pr caller no longer allowed", { repo, pr: pr.number, actor });
      await this.record(
        ticket,
        "system",
        `The merge queue didn't merge PR #${pr.number}: ${error}`,
      );
      return { merged: false, error };
    }
    const base = { projectId: project.id, repo, pr: pr.number, headSha, actor };
    try {
      const mergeSha = await this.host!.mergePullRequest(repo, pr.number, headSha);
      log("INFO", "merge_pr merged", { ...base, mode, mergeSha });
      await this.record(ticket, actor, mergeRecord(pr, mode, actor, entry.approval === "owner"));
      await this.releases?.say(repo, pr, false); // AI-1432: merged, so a re-run check holds nothing.
      return { merged: true, sha: mergeSha };
    } catch (err) {
      // `record` never throws, so only a refused merge lands here: it spends no daily-cap slot.
      if (isAuto(entry) && owned) this.unownedCap.release(project.id);
      const mergeError = errorText(err);
      log("ERROR", "merge_pr merge refused", { ...base, error: mergeError });
      await this.record(
        ticket,
        actor,
        `merge_pr didn't merge PR #${pr.number} at ${headSha.slice(0, 12)} (asked by ${actor}, merge mode ${mode}, verdict merge): the host refused: ${mergeError}`,
      );
      return { merged: false, error: mergeError };
    }
  }

  /** The queue's drop on the PR's ticket: flagged for Andy's Needs-you inbox, or a comment only. */
  private async queueNeedsYou(
    repo: string,
    entry: MergeQueueEntry,
    reason: string,
    flag: boolean,
    note: "dropped" | "held" = "dropped",
  ) {
    const found = await this.queuedPr(repo, entry);
    const ticket =
      "gone" in found
        ? null
        : (await recordedTicketOf(this.tracker, found.project, repo, found.pr)).ticket;
    if (!ticket) {
      log("WARNING", "merge queue drop with no ticket to flag", {
        repo,
        pr: entry.number,
        reason,
        note,
      });
      return;
    }
    const { flagNow, why } = await this.unlessResolving(found, ticket, entry, flag, reason);
    const by = isAuto(entry) ? "Merge when green mode" : askedBy(entry.enqueuedBy);
    const again = isAuto(entry)
      ? "It rejoins the queue on its own once it is clean again"
      : entry.approval === "owner"
        ? "Click Merge again once it is clean on the latest default branch"
        : "Call merge_pr again once it is clean on the latest default branch";
    const text =
      note === "held"
        ? `${flagNow ? "Needs you: " : ""}the merge queue is holding PR #${entry.number} (asked by ${by}): ${why}. It stays queued and merges once the default branch is green, with no second call.`
        : `${flagNow ? "Needs you: " : ""}the merge queue dropped PR #${entry.number} (asked by ${by}): ${why}. ${again}, or merge it yourself.`;
    // AI-853: a stopped update-from-main task already flagged it with the conflicting files and
    // merged PR; the queue's later drop of the parked PR adds a comment, not a vaguer reason.
    const current = ticket.needsAttention ? ticket.needsYouReason : null;
    const syncStopped = current?.kind === "system" && current.cause === "sync_stopped";
    if (flagNow && !syncStopped) {
      await this.tracker.updateTicket(
        ticket.projectId,
        ticket.id,
        {
          fields: {
            needsAttention: true,
            needsYouReason: systemReasonOf("merge_failed", text, this.now()),
          },
        },
        "system",
      );
    }
    await this.record(ticket, "system", text);
  }

  /**
   * AI-853: the queue's hold cap can drop a PR parked on its update-from-main task while that
   * task still runs (its limit is longer). For an automatic entry Andy isn't flagged yet: the
   * task pushes a resolved head that rejoins the queue on its own, or its report flags the
   * ticket with the conflicting files. A caller's entry doesn't rejoin, so Andy is flagged now
   * to merge it again (a later stop of the task replaces the reason). The drop's flag and reason.
   */
  private async unlessResolving(
    found: { gone: string } | { project: Project; pr: PullRequest },
    ticket: Ticket,
    entry: MergeQueueEntry,
    flag: boolean,
    reason: string,
  ): Promise<{ flagNow: boolean; why: string }> {
    if (!flag || !isAuto(entry) || !this.conflicts || "gone" in found) {
      return { flagNow: flag, why: reason };
    }
    return (await this.conflicts.conflictTaskRunning(found.project, ticket, found.pr))
      ? { flagNow: false, why: `${reason}; ${STILL_RESOLVING}` }
      : { flagNow: true, why: reason };
  }

  private async queuedPr(
    repo: string,
    entry: MergeQueueEntry,
  ): Promise<{ gone: string } | { project: Project; pr: PullRequest }> {
    const project = await this.tracker.getProject(entry.projectId);
    if (!project) return { gone: `project ${entry.projectId} is gone` };
    const pr = await this.host!.getPullRequest(repo, entry.number);
    if (!pr || pr.state !== "open") {
      return { gone: `PR #${entry.number} is ${pr?.state ?? "not found"}` };
    }
    if (AGENT_BRANCH.test(pr.headRef) && entry.approval !== "owner") {
      return { gone: `PR #${entry.number} is a build agent's PR` };
    }
    return { project, pr };
  }

  /**
   * ADR-0124 "Record": the merge, who asked, the mode and the verdict, on the PR's ticket. A
   * failed write is logged, never thrown: the merge already happened.
   */
  private async record(ticket: Ticket | null, actor: EventActor, body: string): Promise<void> {
    if (!ticket) return;
    try {
      await this.tracker.addComment(ticket.projectId, ticket.id, body, actor);
    } catch (err) {
      log("ERROR", "merge_pr record failed", { ticket: ticket.key, error: errorText(err) });
    }
  }
}

/** Why an automatic entry may no longer merge (ADR-0223). */
export const NOT_ALL_CLEAN =
  "merge_mode_not_all_clean: the merge mode is no longer Merge when green, so its session or Andy merges it";

/** An entry the control plane queued on its own (ADR-0223), not a caller's `merge_pr`. */
const isAuto = (entry: MergeQueueEntry) =>
  entry.enqueuedBy === AUTO_ACTOR && entry.kind === "merge_pr" && entry.approval !== "owner";
