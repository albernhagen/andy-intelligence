import type {
  CodeHost,
  Project,
  PullRequest,
  Run,
  WatchdogQueue,
  WorkTracker,
} from "@andy/contracts";
import { PR_STAGES } from "./board";
import { type CallBudgetReading, delayHourlyPass } from "./call-budget";
import { AGENT_BRANCH } from "./check-delivery";
import { readMainChecks } from "./merge-facts";
import { repoOfPullRequestUrl } from "./pull-request-sweep";
import type { StallLadder } from "./stall-ladder";
import { isSyncBranch } from "./sync-runs";
import { isOwnerTicket } from "./pr-owner-tickets";

/**
 * The hourly open PR pass (AI-981). The merge queue, updates from main and fix tasks all act on
 * GitHub events: a push, a check finishing, another merge. When no event comes, a ready PR waits:
 * PR 836 sat green with a merge verdict for 41 hours until an unrelated merge woke the queue.
 * This pass looks at every open agent and session PR once an hour, with no event needed:
 *
 * - **Merge:** an agent PR is judged again by the gate, which offers it to the merge queue when
 *   its verdict allows (the same call a check result makes); a session PR goes through the
 *   all-clean auto offer (ADR-0223), which checks the merge mode itself.
 * - **Fix:** the fix sweep (AI-974) runs once, so an agent PR whose required checks failed, or
 *   whose reviews left findings, gets a fix task under the fix caps (ADR-0178: two per PR, the
 *   project's dial, the quota). It rotates through the PRs itself.
 * - **Update from main:** when any PR conflicts with the default branch, one sync tick runs; it
 *   picks the PRs and applies its own caps (ADR-0083, ADR-0222: a PR only behind main merges as
 *   it is, so only a conflict wants an update).
 *
 * - **Repair ladder (AI-1065):** last, the stalled PRs among those found get their next repair
 *   steps (`stall-ladder.ts`), each at most once per stall, before anything is raised to Andy.
 *
 * Starts nothing while the GitHub limit guard is on (AI-917) or the default branch's required
 * checks failed (ADR-0154: the red-main fix task owns that). A paused project or one with builds
 * off is skipped. Caps (ADR-0191): `OPEN_PR_PASS_MAX_PRS` GitHub PR reads and
 * `OPEN_PR_PASS_MAX_LINKS` link reads per project per pass, least recently updated tickets
 * first, so a PR nobody touched comes up before busy ones. Each PR's outcome is logged (one
 * `open pr pass` line per PR) and returned. Never throws: one project or PR failing is logged
 * and the next pass tries again.
 *
 * Automatic everywhere: the control plane queues the next pass on its watchdog queue at boot and
 * after every pass, so managed projects get it with no file of their own.
 *
 * AI-995: a settings apply can change a repo's required checks without any PR event (PR 123's
 * checks had settled before the ruleset changed, so no fix was ever considered). After an apply
 * the App queues one project's pass (`queueOpenPrProjectPass`) a minute or two out: the same
 * judging, fix sweep and caps, for that project only, outside the hourly schedule.
 */

/** GitHub PR reads per project per pass (ADR-0191). */
export const OPEN_PR_PASS_MAX_PRS = 20;
/** Linked-PR reads (one store query each) per project per pass. */
export const OPEN_PR_PASS_MAX_LINKS = 40;
/** Minutes between passes. */
export const OPEN_PR_PASS_MINUTES = 60;
/**
 * Wall-clock time one pass may spend, well under the 60 s request (and queue dispatch) limit:
 * no step starts past it, so a slow GitHub doesn't make the queue retry a whole pass. Judging PRs
 * stops earlier (`OPEN_PR_PASS_JUDGE_MS`), so a project cut short still gets its fix sweep and
 * update-from-main tick. Projects and PRs start at an offset that moves each hour (stateless, so
 * it survives restarts and instances), so a pass that is always cut short still reaches each one.
 */
export const OPEN_PR_PASS_BUDGET_MS = 40_000;
/** Time after which no more PRs are judged in this pass; the rest is left for the repairs. */
export const OPEN_PR_PASS_JUDGE_MS = 28_000;

/**
 * A triggered project pass runs at the whole minute after this delay, so the ruleset GitHub just
 * stored is the one the gate reads, and applies of several repos in one minute share one pass.
 */
export const OPEN_PR_TRIGGER_DELAY_MS = 60_000;

/** When a triggered project pass runs: the whole minute at least the delay after `now`. */
export function triggeredOpenPrPassAt(now: Date): string {
  const minute = 60_000;
  return new Date(
    Math.ceil((now.getTime() + OPEN_PR_TRIGGER_DELAY_MS) / minute) * minute,
  ).toISOString();
}

/**
 * AI-995: queues one open PR pass for each project (once each, however many of its repos were
 * applied), so its open PRs are judged again for merge and fix under the new required checks.
 * Returns the projects queued. A failure is logged and skipped: the hourly pass still comes.
 * Never throws.
 */
export async function queueOpenPrProjectPass(
  queue: Pick<WatchdogQueue, "scheduleCheck"> | null,
  projectIds: readonly string[],
  now: Date,
): Promise<string[]> {
  if (!queue) return [];
  const at = triggeredOpenPrPassAt(now);
  const queued: string[] = [];
  for (const projectId of new Set(projectIds)) {
    try {
      await queue.scheduleCheck({ kind: "open_pr_project", projectId, at });
      queued.push(projectId);
      log("INFO", "open PR pass queued after a settings apply", { projectId, at });
    } catch (err) {
      log("ERROR", "open PR pass after a settings apply not queued", {
        projectId,
        error: errorText(err),
      });
    }
  }
  return queued;
}

/** What the pass did for one PR. */
export type OpenPrAction =
  /** The merge queue took it (queued, or merged at once). */
  | "offered"
  /** Judged again; its verdict doesn't allow a merge yet (or the queue already has it). */
  | "judged"
  /** It conflicts with the default branch: the pass's sync tick looks at it. */
  | "conflict"
  /** A draft, a fork, not into the default branch, or a branch neither agents nor sessions use. */
  | "skipped"
  /** Something failed for this PR; logged, tried again next pass. */
  | "failed";

export interface OpenPrResult {
  pr: number;
  ticket: string;
  kind: "agent" | "session";
  actions: OpenPrAction[];
}

export interface OpenPrProjectResult {
  projectId: string;
  /** The time budget ran out during this project: later PRs and the repairs wait for next pass. */
  cutShort: boolean;
  /** Why nothing was looked at or started; null when the pass ran. */
  skipped:
    | "paused"
    | "builds_off"
    | "no_repo"
    | "github_limit"
    | "main_red"
    // AI-1062: the GitHub call budget is low for this project's priority; the next hour runs it.
    | "call_budget"
    | null;
  prs: OpenPrResult[];
  /** The fix sweep's first started fix task, if any. */
  fixStarted: string | null;
  /** The sync tick's first started update from main, if any. */
  syncStarted: string | null;
  /** AI-1065: repair ladder steps recorded on stalled PRs in this pass. */
  ladderSteps: number;
}

export interface OpenPrPassDeps {
  tracker: Pick<
    WorkTracker,
    "listProjects" | "getProject" | "listTickets" | "getLatestPullRequest"
  >;
  host: Pick<CodeHost, "getPullRequest" | "branchSha" | "listRequiredChecks" | "listHeadChecks">;
  /** The gate's judgement of an agent PR, offering it to the merge queue when clean. */
  gate: {
    recheck(repo: string, number: number, project: Project): Promise<{ result: string }>;
  };
  /** The all-clean auto offer of a session PR (`PullRequestMerger.autoOffer`). */
  offerSessionPr(project: Project, repo: string, number: number): Promise<string>;
  /** The fix sweep over open agent PRs (`CiFixRuns.sweep`, AI-974), under the fix caps. */
  fixer: { sweep(project: Project): Promise<Run | null> };
  /** One update-from-main tick for the project (`SyncRuns.next`). */
  syncer: { next(projectId: string): Promise<Run | null> };
  /** True while the App is low on GitHub calls (AI-917); the pass starts nothing then. */
  gitHubLimited(): boolean;
  /**
   * AI-1062: the fresh GitHub limit reading (`GitHubApiLimit.remaining`), or null with none. The
   * hourly pass delays low-priority projects first when it is low; a project's own pass (AI-995)
   * isn't delayed. Absent: never delayed.
   */
  callBudget?: () => CallBudgetReading;
  /** AI-1065: the repair ladder on stalled PRs; null or absent: off. */
  ladder?: Pick<StallLadder, "project"> | null;
  queue: Pick<WatchdogQueue, "scheduleCheck"> | null;
  now: () => Date;
}

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "open-pr-pass", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** The next pass time: the next whole interval after `now`. */
export function nextOpenPrPassAt(now: Date): string {
  const step = OPEN_PR_PASS_MINUTES * 60_000;
  return new Date((Math.floor(now.getTime() / step) + 1) * step).toISOString();
}

/** Whether the pass looks at this PR, and as which kind. */
export function openPrKind(pr: PullRequest): "agent" | "session" | null {
  if (pr.state !== "open" || pr.draft || pr.fromFork || !pr.intoDefaultBranch) return null;
  if (AGENT_BRANCH.test(pr.headRef)) return "agent";
  if (pr.headRef.startsWith("agent/") || !isSyncBranch(pr.headRef)) return null;
  return "session";
}

/** `items` rotated to start at `offset` (wrapping), so each one comes first in turn. */
export function rotated<T>(items: readonly T[], offset: number): T[] {
  if (!items.length) return [];
  const start = ((offset % items.length) + items.length) % items.length;
  return [...items.slice(start), ...items.slice(0, start)];
}

/**
 * `items` starting where this hour's window of `size` begins (AI-1491): each hour takes the next
 * `size`, so a list longer than the read cap is covered in turn. Each full lap starts one earlier, so no item is skipped and
 * a pass that is always cut short doesn't stop at the same items every lap.
 */
export function hourlyWindow<T>(items: readonly T[], hour: number, size: number): T[] {
  if (items.length <= size) return [...items];
  const passed = hour * size;
  return rotated(items, passed - Math.floor(passed / items.length));
}

export class OpenPrPass {
  /** When the running pass started (epoch ms); none outside a pass. */
  private startedAt: number | null = null;

  constructor(private readonly deps: OpenPrPassDeps) {}

  /** True once the pass has spent `budget` ms; never outside a pass. */
  private spent(budget: number): boolean {
    return this.startedAt !== null && this.deps.now().getTime() - this.startedAt >= budget;
  }

  /** The hour's rotation offset: moves by one each hourly pass. */
  private offset(): number {
    return Math.floor(this.deps.now().getTime() / (OPEN_PR_PASS_MINUTES * 60_000));
  }

  /**
   * Queues the next pass (idempotent per pass time): at boot and before every pass, so the chain
   * restarts with the next deploy if a delivery is ever lost. Never throws.
   */
  async scheduleNext(): Promise<string | null> {
    if (!this.deps.queue) return null;
    // A minute ahead, so a delivery a moment early never re-queues its own (still reserved) slot.
    const at = nextOpenPrPassAt(new Date(this.deps.now().getTime() + 60_000));
    try {
      await this.deps.queue.scheduleCheck({ kind: "open_pr_pass", at });
      return at;
    } catch (err) {
      log("ERROR", "next open PR pass not queued", { at, error: errorText(err) });
      return null;
    }
  }

  /** One pass over every project. Never throws. */
  async pass(): Promise<OpenPrProjectResult[]> {
    let projects: Project[];
    try {
      projects = await this.deps.tracker.listProjects();
    } catch (err) {
      log("ERROR", "open PR pass couldn't list projects", { error: errorText(err) });
      return [];
    }
    const out: OpenPrProjectResult[] = [];
    this.startedAt = this.deps.now().getTime();
    try {
      for (const project of rotated(projects, this.offset())) {
        if (this.spent(OPEN_PR_PASS_JUDGE_MS)) {
          log("WARNING", "open PR pass out of time", {
            reached: out.length,
            projects: projects.length,
          });
          break;
        }
        try {
          const result = this.delayed(project) ?? (await this.project(project));
          out.push(result);
          if (result.cutShort) break;
        } catch (err) {
          log("ERROR", "open PR pass failed for a project", {
            projectId: project.id,
            error: errorText(err),
          });
        }
      }
    } finally {
      this.startedAt = null;
    }
    return out;
  }

  /**
   * AI-995: one project's pass, queued after its settings were applied: the same steps, skips and
   * caps as the hourly pass, inside the same time budget. It runs on its own instance, so its
   * clock never resets an hourly pass running beside it. Null when the project is gone. Never
   * throws.
   */
  projectPass(projectId: string): Promise<OpenPrProjectResult | null> {
    return new OpenPrPass(this.deps).onlyProject(projectId);
  }

  private async onlyProject(projectId: string): Promise<OpenPrProjectResult | null> {
    this.startedAt = this.deps.now().getTime();
    try {
      const project = await this.deps.tracker.getProject(projectId);
      return project ? await this.project(project) : null;
    } catch (err) {
      log("ERROR", "open PR pass failed for a project", { projectId, error: errorText(err) });
      return null;
    } finally {
      this.startedAt = null;
    }
  }

  /** One project's pass. */
  async project(project: Project): Promise<OpenPrProjectResult> {
    const result: OpenPrProjectResult = {
      projectId: project.id,
      skipped: null,
      cutShort: false,
      prs: [],
      fixStarted: null,
      syncStarted: null,
      ladderSteps: 0,
    };
    const repo = project.repos[0];
    const skip = (why: NonNullable<OpenPrProjectResult["skipped"]>) => {
      result.skipped = why;
      log("INFO", "open PR pass skipped", { projectId: project.id, reason: why });
      return result;
    };
    const why = this.skipReason(project);
    if (why || !repo) return skip(why ?? "no_repo");

    const open = await this.openPrs(project, repo);
    const first = open[0];
    if (!first) return result;
    // ADR-0154: a red default branch holds every merge, and its own fix task comes first.
    if (await this.mainRed(repo, first.pr)) return skip("main_red");

    // Rotated by the hour: a pass that is always cut short still reaches every PR in turn.
    for (const { ticket, pr, kind } of rotated(open, this.offset())) {
      if (this.spent(OPEN_PR_PASS_JUDGE_MS)) {
        result.cutShort = true;
        log("WARNING", "open PR pass out of time", {
          projectId: project.id,
          reached: result.prs.length,
        });
        break;
      }
      if (this.deps.gitHubLimited()) {
        log("INFO", "open PR pass stopped: GitHub calls low", { projectId: project.id });
        break;
      }
      const actions = await this.one(project, repo, pr, kind);
      const row: OpenPrResult = { pr: pr.number, ticket, kind, actions };
      result.prs.push(row);
      log("INFO", "open pr pass", { projectId: project.id, ...row });
    }
    await this.repair(project, result);
    await this.ladder(project, repo, open, result);
    return result;
  }

  /** AI-1062: the project's hourly pass waits for the next hour on a low call budget; logged. */
  private delayed(project: Project): OpenPrProjectResult | null {
    const reading = this.deps.callBudget?.() ?? null;
    if (!delayHourlyPass(project, "open PR pass", reading)) return null;
    return {
      projectId: project.id,
      skipped: "call_budget",
      cutShort: false,
      prs: [],
      fixStarted: null,
      syncStarted: null,
      ladderSteps: 0,
    };
  }

  /** Why the project's pass starts nothing, before any read; null: it runs. */
  private skipReason(project: Project): OpenPrProjectResult["skipped"] {
    if (!project.repos[0]) return "no_repo";
    if (project.paused) return "paused";
    if (!project.buildEnabled) return "builds_off";
    if (this.deps.gitHubLimited()) return "github_limit";
    return null;
  }

  /**
   * After the PRs were judged: the fix sweep when any agent PR was seen (it picks the red ones
   * and applies the fix caps), and one update-from-main tick when any PR conflicts.
   */
  private async repair(project: Project, result: OpenPrProjectResult): Promise<void> {
    // Each step starts only inside the pass's budget, so the request ends before its limit.
    const may = () => {
      if (!this.spent(OPEN_PR_PASS_BUDGET_MS)) return !this.deps.gitHubLimited();
      result.cutShort = true;
      return false;
    };
    if (result.prs.some((r) => r.kind === "agent") && may()) {
      result.fixStarted = await this.started("fix sweep", project, () =>
        this.deps.fixer.sweep(project),
      );
    }
    const conflicts = result.prs.some((r) => r.actions.includes("conflict"));
    if (conflicts && may()) {
      result.syncStarted = await this.started("update-from-main tick", project, () =>
        this.deps.syncer.next(project.id),
      );
    }
    if (result.fixStarted || result.syncStarted) {
      log("INFO", "open PR pass started tasks", {
        projectId: project.id,
        fixStarted: result.fixStarted,
        syncStarted: result.syncStarted,
      });
    }
  }

  /** AI-1065: the repair ladder on the stalled PRs among those found, inside the budget. */
  private async ladder(
    project: Project,
    repo: string,
    open: readonly { ticket: string; pr: PullRequest }[],
    result: OpenPrProjectResult,
  ): Promise<void> {
    if (!this.deps.ladder) return;
    const may = () => !this.spent(OPEN_PR_PASS_BUDGET_MS) && !this.deps.gitHubLimited();
    if (!may()) return;
    const prs = new Map(open.map((o) => [o.ticket, o.pr]));
    const steps = await this.deps.ladder.project(project, repo, prs, may);
    result.ladderSteps = steps.length;
  }

  /** The id of the task a step started, or null; a failure is logged. */
  private async started(
    step: string,
    project: Project,
    fn: () => Promise<Run | null>,
  ): Promise<string | null> {
    try {
      return (await fn())?.id ?? null;
    } catch (err) {
      log("WARNING", `open PR pass ${step} failed`, {
        projectId: project.id,
        error: errorText(err),
      });
      return null;
    }
  }

  /** What the pass does for one open PR. */
  private async one(
    project: Project,
    repo: string,
    pr: PullRequest,
    kind: "agent" | "session",
  ): Promise<OpenPrAction[]> {
    const actions: OpenPrAction[] = [];
    if (pr.conflicts === true) actions.push("conflict");
    try {
      if (kind === "agent") {
        const judged = await this.deps.gate.recheck(repo, pr.number, project);
        actions.push(
          judged.result === "queued" || judged.result === "merged" ? "offered" : "judged",
        );
      } else {
        const offered = await this.deps.offerSessionPr(project, repo, pr.number);
        actions.push(offered === "queued" || offered === "merged" ? "offered" : "judged");
      }
    } catch (err) {
      actions.push("failed");
      log("WARNING", "open PR pass failed for a PR", {
        projectId: project.id,
        pr: pr.number,
        error: errorText(err),
      });
    }
    return actions;
  }

  /**
   * Open PRs, at most `OPEN_PR_PASS_MAX_PRS` GitHub reads: per ticket in a PR stage, its latest
   * linked PR when that link is open and in the project's repo. Least recently updated first;
   * with more tickets than the cap, by ticket key from this hour's window (AI-1491), so a long
   * list of PRs waiting for Andy never hides the rest.
   */
  private async openPrs(
    project: Project,
    repo: string,
  ): Promise<{ ticket: string; pr: PullRequest; kind: "agent" | "session" }[]> {
    const tickets = (
      await Promise.all(
        PR_STAGES.map((stage) => this.deps.tracker.listTickets(project.id, { stage })),
      )
    )
      .flat()
      // AI-990: an unowned PR's owner ticket waits in review too; the unowned PR sweep works its
      // PR, so it doesn't spend this pass's PR reads.
      .filter((t) => !t.archived && t.type !== "epic" && !isOwnerTicket(t))
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    if (tickets.length > OPEN_PR_PASS_MAX_PRS) tickets.sort((a, b) => a.key.localeCompare(b.key));
    const window = hourlyWindow(tickets, this.offset(), OPEN_PR_PASS_MAX_PRS);
    const out: { ticket: string; pr: PullRequest; kind: "agent" | "session" }[] = [];
    const seen = new Set<number>();
    let reads = 0;
    for (const ticket of window.slice(0, OPEN_PR_PASS_MAX_LINKS)) {
      if (reads >= OPEN_PR_PASS_MAX_PRS) {
        log("INFO", "open PR pass capped", { projectId: project.id, cap: OPEN_PR_PASS_MAX_PRS });
        break;
      }
      const link = await this.deps.tracker.getLatestPullRequest(project.id, ticket.id);
      if (!link || link.state !== "open" || seen.has(link.number)) continue;
      if (repoOfPullRequestUrl(link.url)?.toLowerCase() !== repo.toLowerCase()) continue;
      seen.add(link.number);
      reads++;
      let pr: PullRequest | null;
      try {
        pr = await this.deps.host.getPullRequest(repo, link.number);
      } catch (err) {
        log("WARNING", "open PR pass couldn't read a PR", {
          projectId: project.id,
          pr: link.number,
          error: errorText(err),
        });
        continue;
      }
      const kind = pr && pr.url === link.url ? openPrKind(pr) : null;
      if (pr && kind) out.push({ ticket: ticket.key, pr, kind });
    }
    return out;
  }

  /** True when the default branch's required checks failed on its tip; unknown is not red. */
  private async mainRed(repo: string, pr: PullRequest): Promise<boolean> {
    let tip: string | null = null;
    try {
      tip = await this.deps.host.branchSha(repo, pr.baseRef);
    } catch (err) {
      log("WARNING", "open PR pass couldn't read the default branch", {
        repo,
        error: errorText(err),
      });
    }
    const checks = await readMainChecks(this.deps.host, repo, pr.baseRef, tip, "open-pr-pass");
    return checks?.state === "failed";
  }
}
