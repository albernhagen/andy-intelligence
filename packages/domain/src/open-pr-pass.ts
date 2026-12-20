import type {
  CodeHost,
  Project,
  PullRequest,
  Run,
  WatchdogQueue,
  WorkTracker,
} from "@andy/contracts";
import { PR_STAGES } from "./board";
import { AGENT_BRANCH } from "./check-delivery";
import { readMainChecks } from "./merge-facts";
import { repoOfPullRequestUrl } from "./pull-request-sweep";
import { isSyncBranch } from "./sync-runs";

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
 */

/** GitHub PR reads per project per pass (ADR-0191). */
export const OPEN_PR_PASS_MAX_PRS = 20;
/** Linked-PR reads (one store query each) per project per pass. */
export const OPEN_PR_PASS_MAX_LINKS = 40;
/** Minutes between passes. */
export const OPEN_PR_PASS_MINUTES = 60;
/**
 * Wall-clock time one pass may spend, well under the 60 s request (and queue dispatch) limit. Past
 * it the pass stops, returns what it did, and the next pass starts with the project and PR it
 * didn't reach, so a slow GitHub never makes the queue retry a whole pass.
 */
export const OPEN_PR_PASS_BUDGET_MS = 40_000;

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
  skipped: "paused" | "builds_off" | "no_repo" | "github_limit" | "main_red" | null;
  prs: OpenPrResult[];
  /** The fix sweep's first started fix task, if any. */
  fixStarted: string | null;
  /** The sync tick's first started update from main, if any. */
  syncStarted: string | null;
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

export class OpenPrPass {
  /** Where the next pass starts: the first project and, per project, PR this one didn't reach. */
  private projectCursor = 0;
  private readonly prCursor = new Map<string, number>();
  /** The running pass's end (epoch ms); none outside a pass. */
  private deadline = Infinity;

  constructor(private readonly deps: OpenPrPassDeps) {}

  private outOfTime(): boolean {
    return this.deps.now().getTime() >= this.deadline;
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
    this.deadline = this.deps.now().getTime() + OPEN_PR_PASS_BUDGET_MS;
    try {
      const start = projects.length ? this.projectCursor % projects.length : 0;
      for (let i = 0; i < projects.length; i++) {
        const project = projects[(start + i) % projects.length];
        if (!project) break;
        if (this.outOfTime()) {
          // The next pass starts with the first project this one didn't reach.
          this.projectCursor = start + i;
          log("WARNING", "open PR pass out of time", {
            reached: i,
            projects: projects.length,
            budgetMs: OPEN_PR_PASS_BUDGET_MS,
          });
          break;
        }
        try {
          const result = await this.project(project);
          out.push(result);
          if (result.cutShort) {
            this.projectCursor = start + i;
            break;
          }
        } catch (err) {
          log("ERROR", "open PR pass failed for a project", {
            projectId: project.id,
            error: errorText(err),
          });
        }
      }
    } finally {
      this.deadline = Infinity;
    }
    return out;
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

    // Rotated: a pass cut short starts the next one at the first PR it didn't reach.
    const from = (this.prCursor.get(project.id) ?? 0) % open.length;
    for (let i = 0; i < open.length; i++) {
      const next = open[(from + i) % open.length];
      if (!next) break;
      const { ticket, pr, kind } = next;
      if (this.outOfTime()) {
        result.cutShort = true;
        this.prCursor.set(project.id, from + i);
        log("WARNING", "open PR pass out of time", { projectId: project.id, reached: i });
        return result;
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
    return result;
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
    if (result.prs.some((r) => r.kind === "agent") && !this.deps.gitHubLimited()) {
      result.fixStarted = await this.started("fix sweep", project, () =>
        this.deps.fixer.sweep(project),
      );
    }
    const conflicts = result.prs.some((r) => r.actions.includes("conflict"));
    if (conflicts && !this.deps.gitHubLimited()) {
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
   * linked PR when that link is open and in the project's repo. Least recently updated first.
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
      .filter((t) => !t.archived && t.type !== "epic")
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const out: { ticket: string; pr: PullRequest; kind: "agent" | "session" }[] = [];
    const seen = new Set<number>();
    let reads = 0;
    for (const ticket of tickets.slice(0, OPEN_PR_PASS_MAX_LINKS)) {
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
