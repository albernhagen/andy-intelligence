import {
  WorkTrackerError,
  type CodeHost,
  type DeployFix,
  type MergeQueueState,
  type MergeQueueStore,
  type NewTicket,
  type Project,
  type Ticket,
  type WorkTracker,
  type WorkflowRun,
} from "@andy/contracts";
import { REPORTING_WORKFLOWS } from "./deployment-reports";
import {
  DEPLOY_FIX_PREFIX,
  MAIN_FIX_DAILY_CAP,
  SAFE_REPO,
  SAFE_SHA,
  fixesToday,
  isAnyFixTicketFor,
  isDeployFixTicketFor,
  repoLine,
  safeChecks,
  startFixBuild,
} from "./main-fixes";
import type { RunService } from "./runs";
import type { TicketService } from "./tickets";

/**
 * A failed deploy on main files its fix (AI-726, ADR-0251). The red-main fixer (AI-615,
 * ADR-0225) acts on failed required checks; a project's deploy workflow is not one, so on Dec 9
 * five deploys failed in a row at the image scan and nothing noticed. Now the repo's deploy
 * workflow (`.github/workflows/deploy.yml`, the same file in every `cloud-run` project; the file
 * its settings name in an `own-workflow` one, AI-1516) finishing `failure` or `timed_out` on the
 * default branch files one `bug` ticket, "Fix deploy: <job> failed", moves it to Ready and starts
 * its build, like a red main's fix.
 *
 * The signal is the code host's `workflow_run` event, not the deploy's own report: a deploy that
 * stops before its deploy job (the image scan) never reports. Only `push` and
 * `workflow_dispatch` runs count; neither can come from a fork. An `own-workflow` project's file
 * has its own triggers, so a tag named like the default branch can run it: its run also has to be
 * of a commit that branch holds (`offBranchWhy`).
 *
 * One fix per failure streak: while the repo's fix ticket is open, a further failure comments on
 * it. The ticket is kept on the repo's merge queue record (`deployFix`), so a successful deploy
 * reads one record, not the project's tickets; it notes the ticket once. Caps: the main fixes'
 * daily cap, shared (`MAIN_FIX_DAILY_CAP` per repo per 24 hours); past it, or when the build
 * can't start, the ticket is flagged Needs-you (`deploy_fix`) with the run's link and a Start fix
 * build button.
 *
 * AI-659: this ticket is the one fix for a failed deploy run: the verification run
 * (`VerificationService`) sends none of the deploy's tickets back, and reads `openFix` only to
 * name an earlier run's fix in the deployment's record.
 *
 * AI-1180: each failure also leaves a `**Failed deploy run**` system mark on the ticket
 * (`deployRunComment`), so its build's prompt carries the failed jobs and log end
 * (`deploy-failure-context.ts`): the build sandbox has no code-host token to read them itself.
 * A later good deploy closes the ticket as Cancelled when no task runs on it and no PR is open
 * (Backlog, Ready or In progress): the failure was transient or another change fixed it, so it
 * no longer blocks all work. A running task or an open PR keeps it open, with a note.
 */

/** The workflow file a deploy runs from, as the code host names it. */
export const DEPLOY_WORKFLOW_PATH = `.github/workflows/${REPORTING_WORKFLOWS.deploy}`;
/** A filing claimed this long ago and not done (a crash) may be taken over by the next failure. */
export const DEPLOY_FIX_CLAIM_MS = 2 * 60_000;
/** `openFix` while the repo's Fix deploy ticket is being filed (no key yet). */
export const DEPLOY_FIX_FILING = "the Fix deploy ticket being filed";
const MAX_WRITE_RETRIES = 5;
const TRIGGERS = new Set(["push", "workflow_dispatch"]);
const FAILED = new Set(["failure", "timed_out"]);
const JOB_FAILED = new Set(["failure", "timed_out", "cancelled"]);
/** Closed for a streak: a fix that merged (Verifying) and failed again needs a new fix. */
const STREAK_OVER = new Set(["done", "cancelled", "verifying"]);
/** Stages a good deploy may cancel the fix from: no PR is open on it yet (In progress: flagged). */
const NO_PR_YET = new Set(["backlog", "ready", "in_progress"]);
export const SAFE_RUN_ID = /^[0-9]{1,20}$/;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "deploy-fixes", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 500);

/** The workflow file whose runs are the project's deploys; null: the platform follows none. */
export function deployWorkflowPath(
  project: Pick<Project, "deployKind" | "deployWorkflow">,
): string | null {
  if (project.deployKind === "cloud-run") return DEPLOY_WORKFLOW_PATH;
  return project.deployKind === "own-workflow" && project.deployWorkflow !== null
    ? `.github/workflows/${project.deployWorkflow}`
    : null;
}

/** A finished deploy run on `repo`'s default branch: `failed`, `succeeded`, or null (not one). */
export function deployOutcome(
  repo: string,
  project: Pick<Project, "deployKind" | "deployWorkflow" | "repos">,
  run: WorkflowRun,
): "failed" | "succeeded" | null {
  const path = deployWorkflowPath(project);
  if (path === null) return null;
  if (project.deployKind === "own-workflow") {
    // Releases are read from the project's first repo, so only its own runs are the deploys.
    const same = (other: string | null | undefined) => other?.toLowerCase() === repo.toLowerCase();
    if (!same(project.repos[0]) || !same(run.headRepo)) return null;
  }
  if (run.path !== path || run.onDefaultBranch !== true) return null;
  if (run.status !== "completed" || !TRIGGERS.has(run.trigger)) return null;
  if (!SAFE_REPO.test(repo) || !SAFE_SHA.test(run.headSha) || !SAFE_RUN_ID.test(run.id)) {
    return null;
  }
  if (run.conclusion === "success") return "succeeded";
  return run.conclusion && FAILED.has(run.conclusion) ? "failed" : null;
}

/**
 * Why the run doesn't count: the default branch (the branch itself, never a tag of that name)
 * doesn't hold commit `sha`, or the code host can't say. Null when it does. The tip is read first:
 * a compare by name could resolve to the tag.
 */
export async function offBranchWhy(
  host: Pick<CodeHost, "branchSha" | "headContains">,
  repo: string,
  branch: string,
  sha: string,
): Promise<string | null> {
  const tip = await host.branchSha(repo, branch);
  const onDefault = tip === null ? null : await host.headContains(repo, tip, sha);
  if (onDefault === true) return null;
  return onDefault === false
    ? "its commit isn't on the default branch"
    : "the code host couldn't say whether its commit is on the default branch";
}

/** The run's own page: built from the repo and id, never taken from the event. */
export const runUrl = (repo: string, runId: string) =>
  `https://github.com/${repo}/actions/runs/${runId}`;

/** Starts the system comment that names a failed deploy's run; also how the prompt finds it. */
export const DEPLOY_RUN_PREFIX = "**Failed deploy run**";
/** The comment for a ticket a failed deploy sent back; null when a part isn't safe to write. */
export function deployRunComment(repo: string, sha: string, runId: string): string | null {
  if (!SAFE_REPO.test(repo) || !SAFE_SHA.test(sha) || !SAFE_RUN_ID.test(runId)) return null;
  return `${DEPLOY_RUN_PREFIX}: ${runUrl(repo, runId)} (commit ${sha}). A fix build started from this ticket gets the run's failed jobs and the end of its log.`;
}

/** One failed job of the run, its page and (when the host says) its check run id. */
export interface FailedJob {
  name: string;
  url: string;
  id?: number | null;
}

/**
 * The failed jobs (at most 5) of deploy run `runId` at `sha`: the commit's check runs whose page
 * is one of that run's jobs. Throws when the host can't be read.
 */
export async function failedRunJobs(
  host: Pick<CodeHost, "listHeadChecks">,
  repo: string,
  runId: string,
  sha: string,
): Promise<FailedJob[]> {
  const prefix = `${runUrl(repo, runId)}/job/`.toLowerCase();
  const checks = (await host.listHeadChecks(repo, sha)).items;
  return checks
    .flatMap((c) =>
      c.url?.toLowerCase().startsWith(prefix) &&
      c.conclusion !== null &&
      JOB_FAILED.has(c.conclusion)
        ? [{ name: c.name, url: c.url, id: c.id ?? null }]
        : [],
    )
    .slice(0, 5);
}

export const deployFixTitle = (jobs: readonly string[]) => {
  const names = jobs.length > 0 ? safeChecks(jobs) : [];
  return names.length > 0 && names[0] !== "a required check"
    ? `${DEPLOY_FIX_PREFIX}${names.join(", ")} failed`
    : `${DEPLOY_FIX_PREFIX}the deploy workflow failed`;
};

/**
 * The fix ticket: a small bug, built by an agent, with links only (no log text). `ownWorkflow` is
 * the file an `own-workflow` project deploys with (AI-1516): its steps are the project's own, so
 * the text names none.
 */
export function deployFixTicket(
  repo: string,
  sha: string,
  runId: string,
  jobs: readonly FailedJob[],
  ownWorkflow: string | null = null,
): NewTicket {
  const names = safeChecks(jobs.map((j) => j.name));
  const named = jobs.filter((j) => names.includes(j.name));
  const short = sha.slice(0, 12);
  const commit = `https://github.com/${repo}/commit/${sha}`;
  const run = runUrl(repo, runId);
  const words = ownWorkflow
    ? {
        workflow: `The project's deploy workflow (\`${ownWorkflow}\`)`,
        live: "What merged since the last good deploy may not be live until a deploy succeeds.",
        keep: "Don't skip or weaken any step of the workflow, and don't raise timeouts alone.",
        criterion: "No step of the deploy workflow is skipped or weakened to make it pass",
      }
    : {
        workflow: "The deploy workflow",
        live: "Nothing merged since the last good deploy is live until a deploy succeeds.",
        keep: "Don't skip or weaken the image scan or any other step, don't use the deploy's break-glass input, and don't raise timeouts alone. A new vulnerability: update the base image or package that carries it.",
        criterion: "No scan, check or deploy step is skipped or weakened to make it pass",
      };
  return {
    type: "bug",
    title: deployFixTitle(named.map((j) => j.name)),
    body: [
      `${words.workflow} failed on the default branch of ${repo} at [${short}](${commit}): ${run}. ${words.live}`,
      repoLine(repo),
      `Failed commit: ${sha}`,
      `Failed run: ${run}`,
      [
        "Failed jobs:",
        ...(named.length > 0 ? named.map((j) => `- \`${j.name}\`: ${j.url}`) : [`- ${run}`]),
      ].join("\n"),
      `Read the failed job's log, find the cause on main, and fix it with the smallest change on a branch from the latest main. ${words.keep} A cause outside the repo (a cloud outage, a missing secret, variable or permission): report it as a blocker instead of changing code.`,
    ].join("\n\n"),
    acceptanceCriteria: [
      "When this fix merges, the deploy workflow shall succeed on the default branch",
      words.criterion,
    ],
    size: "S",
    sizeReason: "One failed deploy run; the job log names the failure.",
    overrides: { assignee: "agent" },
  };
}

export class DeployFixes {
  constructor(
    private readonly host: Pick<CodeHost, "listHeadChecks" | "branchSha" | "headContains">,
    private readonly tracker: Pick<
      WorkTracker,
      "listTickets" | "getTicket" | "getProject" | "addComment" | "updateTicket"
    >,
    /** Built after this (services wiring): read when a fix is due. */
    private readonly tickets: () => Pick<TicketService, "create" | "move"> | null,
    private readonly runs: Pick<RunService, "start" | "activeForTicket">,
    private readonly store: MergeQueueStore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * The repo's open Fix deploy ticket, by key (AI-659): an earlier deploy run failed and its fix
   * hasn't merged, so main was already failing to deploy. `DEPLOY_FIX_FILING` while a filing is
   * under way. Null when there is none, or when a good deploy came after it (`recovered`): a
   * failure after that may be a new one, and when run `ownRunId` filed it: that is the failure
   * being asked about, not an earlier one. Null too when `ownRunId` is null: the failure can't be
   * told apart from the one that filed the fix. Throws when the record or ticket can't be read.
   */
  async openFix(repo: string, ownRunId: string | null): Promise<string | null> {
    if (ownRunId === null) return null;
    const fix = (await this.store.get(repo)).deployFix;
    if (!fix || fix.recovered || fix.runId === ownRunId) return null;
    if (fix.ticketId === null) {
      const fresh = this.now().getTime() - Date.parse(fix.at) < DEPLOY_FIX_CLAIM_MS;
      return fresh ? DEPLOY_FIX_FILING : null;
    }
    const ticket = await this.tracker.getTicket(fix.projectId, fix.ticketId);
    return ticket && !ticket.archived && !STREAK_OVER.has(ticket.stage) ? ticket.key : null;
  }

  /** A finished workflow run on one of `project`'s repos. Never throws. */
  async workflowRunCompleted(project: Project, repo: string, run: WorkflowRun): Promise<void> {
    const outcome = deployOutcome(repo, project, run);
    if (!outcome) return;
    try {
      if (project.deployKind === "own-workflow") {
        // `headBranch` is set whenever there is an outcome: it is the default branch's name.
        const why = await offBranchWhy(this.host, repo, run.headBranch ?? "", run.headSha);
        if (why !== null) {
          log("WARNING", `deploy ${outcome} not acted on: ${why}`, { repo, runId: run.id });
          return;
        }
      }
      if (outcome === "failed") await this.failed(project, repo, run);
      else await this.succeeded(repo, run);
    } catch (err) {
      log("ERROR", `deploy ${outcome}: fix bookkeeping failed`, {
        repo,
        runId: run.id,
        error: errorText(err),
      });
    }
  }

  private async failed(project: Project, repo: string, run: WorkflowRun): Promise<void> {
    const projectId = project.id;
    const tickets = this.tickets();
    if (!tickets) {
      log("WARNING", "deploy fix: no ticket service", { repo, runId: run.id });
      return;
    }
    const seen = (await this.store.get(repo)).deployFix;
    const jobs = await this.failedJobs(repo, run);
    if (seen?.ticketId && (await this.commentIfOpen(seen, seen.ticketId, repo, run, jobs))) return;
    const at = this.now();
    if (
      seen &&
      seen.ticketId === null &&
      at.getTime() - Date.parse(seen.at) < DEPLOY_FIX_CLAIM_MS
    ) {
      log("INFO", "deploy fix: another filing is under way", { repo, runId: run.id });
      return;
    }
    // Claim the filing: one of two concurrent failures files, the other stops here.
    const claim: DeployFix = {
      projectId,
      ticketId: null,
      key: null,
      runId: run.id,
      at: at.toISOString(),
      recovered: false,
    };
    const same = (a?: DeployFix | null, b?: DeployFix | null) =>
      JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (
      !(await this.write(repo, (q) =>
        same(q.deployFix, seen) ? { ...q, deployFix: claim } : null,
      ))
    ) {
      log("INFO", "deploy fix: claimed elsewhere", { repo, runId: run.id });
      return;
    }
    const all = await this.tracker.listTickets(projectId);
    // A fix the record lost (or filed before it): reuse it.
    const open = all.find(
      (t) => isDeployFixTicketFor(t, repo) && !t.archived && !STREAK_OVER.has(t.stage),
    );
    if (open) {
      await this.comment(open, repo, run, jobs);
      await this.record(repo, claim, open);
      return;
    }
    const today = fixesToday(
      all.filter((t) => isAnyFixTicketFor(t, repo)),
      at,
    );
    const ticket = await tickets.create(
      projectId,
      deployFixTicket(
        repo,
        run.headSha,
        run.id,
        jobs,
        project.deployKind === "own-workflow" ? deployWorkflowPath(project) : null,
      ),
      "system",
    );
    await this.record(repo, claim, ticket);
    await this.markRun(ticket, repo, run);
    const where = `${runUrl(repo, run.id)}${jobs.length > 0 ? ` (${safeChecks(jobs.map((j) => j.name)).join(", ")})` : ""}`;
    await startFixBuild(
      { tracker: this.tracker, tickets, runs: this.runs, now: this.now },
      ticket,
      today,
      {
        cause: "deploy_fix",
        capped: `Needs you: the deploy failed on ${repo}: ${where}. This repo's cap of ${MAIN_FIX_DAILY_CAP} automatic fix tasks in 24 hours is reached, so none started. Start the fix build here, or fix the deploy by hand.`,
        notStarted: (why) =>
          `Needs you: the deploy failed on ${repo}: ${where}, and its fix task couldn't start: ${why}. Start the fix build here once that is settled, or fix the deploy by hand.`,
        log: { repo, sha: run.headSha, runId: run.id, kind: "deploy" },
      },
    );
  }

  /** The recorded fix is still open: a comment, and the streak goes on. True when it was open. */
  private async commentIfOpen(
    seen: DeployFix,
    ticketId: string,
    repo: string,
    run: WorkflowRun,
    jobs: readonly FailedJob[],
  ): Promise<boolean> {
    const ticket = await this.tracker.getTicket(seen.projectId, ticketId);
    if (!ticket || ticket.archived || STREAK_OVER.has(ticket.stage)) return false;
    await this.comment(ticket, repo, run, jobs);
    if (seen.recovered) {
      // Green, then red again before the fix landed: the next good deploy notes it again.
      await this.write(repo, (q) =>
        q.deployFix?.ticketId === seen.ticketId
          ? { ...q, deployFix: { ...q.deployFix, recovered: false } }
          : null,
      );
    }
    return true;
  }

  private async comment(
    ticket: Pick<Ticket, "projectId" | "id" | "key">,
    repo: string,
    run: WorkflowRun,
    jobs: readonly FailedJob[],
  ): Promise<void> {
    const names = jobs.length > 0 ? ` (${safeChecks(jobs.map((j) => j.name)).join(", ")})` : "";
    // The mark leads, so the next fix build reads this run's jobs and log end (AI-1180).
    const mark = deployRunComment(repo, run.headSha, run.id);
    await this.tracker.addComment(
      ticket.projectId,
      ticket.id,
      `${mark ? `${mark}\n\n` : ""}The deploy failed again at ${run.headSha.slice(0, 12)}${names}: ${runUrl(repo, run.id)}. No second fix task starts while this ticket is open.`,
      "system",
    );
    log("INFO", "deploy failed again: fix ticket open", {
      repo,
      runId: run.id,
      ticket: ticket.key,
    });
  }

  /** The failed run's mark, which the fix build's prompt reads (AI-1180). */
  private async markRun(
    ticket: Pick<Ticket, "projectId" | "id">,
    repo: string,
    run: WorkflowRun,
  ): Promise<void> {
    const mark = deployRunComment(repo, run.headSha, run.id);
    if (mark) await this.tracker.addComment(ticket.projectId, ticket.id, mark, "system");
  }

  /** Stores the filed (or reused) ticket over this filing's claim. */
  private async record(repo: string, claim: DeployFix, ticket: Pick<Ticket, "id" | "key">) {
    await this.write(repo, (q) =>
      q.deployFix?.runId === claim.runId && q.deployFix.ticketId === null
        ? { ...q, deployFix: { ...claim, ticketId: ticket.id, key: ticket.key } }
        : null,
    );
  }

  /**
   * A good deploy: the streak's fix ticket is cancelled when nothing works on it (AI-1180), else
   * told once. One record read when there's none.
   */
  private async succeeded(repo: string, run: WorkflowRun): Promise<void> {
    const fix = (await this.store.get(repo)).deployFix;
    if (!fix?.ticketId || fix.recovered) return;
    // Run ids rise with time: a good run older than the failure that filed the fix says nothing
    // about it (an earlier commit's deploy finishing late).
    if (Number(run.id) < Number(fix.runId)) return;
    const marked = await this.write(repo, (q) =>
      q.deployFix?.ticketId === fix.ticketId && !q.deployFix.recovered
        ? { ...q, deployFix: { ...q.deployFix, recovered: true } }
        : null,
    );
    if (!marked) return;
    const ticket = await this.tracker.getTicket(fix.projectId, fix.ticketId);
    if (!ticket || ticket.archived) return;
    const where = `${run.headSha.slice(0, 12)}: ${runUrl(repo, run.id)}`;
    if (STREAK_OVER.has(ticket.stage)) {
      await this.tracker.addComment(
        fix.projectId,
        fix.ticketId,
        `The deploy succeeded at ${where}: main deploys again.`,
        "system",
      );
      log("INFO", "deploy succeeded: fix ticket told", { repo, runId: run.id, ticket: ticket.key });
      return;
    }
    // In progress counts only once flagged: its task ended without a PR (AI-1127). Unflagged, a
    // task may be about to open one.
    const idle =
      NO_PR_YET.has(ticket.stage) &&
      (ticket.stage !== "in_progress" || ticket.needsAttention) &&
      (await this.runs.activeForTicket(fix.projectId, fix.ticketId)).length === 0;
    if (idle) {
      await this.tracker.updateTicket(
        fix.projectId,
        fix.ticketId,
        {
          fields: { needsAttention: false, needsYouReason: null },
          stage: {
            to: "cancelled",
            forced: false,
            reason: `A later deploy succeeded at ${where}, so main deploys again and nothing is left to fix. A new failure files a new fix.`,
          },
        },
        "system",
      );
      log("INFO", "deploy succeeded: idle fix ticket cancelled", {
        repo,
        runId: run.id,
        ticket: ticket.key,
      });
      return;
    }
    await this.tracker.addComment(
      fix.projectId,
      fix.ticketId,
      `The deploy succeeded at ${where}, before this fix merged. If nothing is left to fix, cancel this ticket and close its PR; if the failure can come back, keep it and fix the cause.`,
      "system",
    );
    log("INFO", "deploy succeeded: fix ticket told", { repo, runId: run.id, ticket: ticket.key });
  }

  /** The run's failed jobs and their pages; empty when the host can't say. */
  private async failedJobs(repo: string, run: WorkflowRun): Promise<FailedJob[]> {
    try {
      return await failedRunJobs(this.host, repo, run.id, run.headSha);
    } catch (err) {
      log("WARNING", "deploy fix: checks read failed", { repo, error: errorText(err) });
      return [];
    }
  }

  /** Read, change, compare-and-set; true when this call wrote. */
  private async write(
    repo: string,
    change: (q: MergeQueueState) => MergeQueueState | null,
  ): Promise<boolean> {
    for (let i = 0; i < MAX_WRITE_RETRIES; i++) {
      const q = await this.store.get(repo);
      const next = change(q);
      if (!next) return false;
      try {
        await this.store.put(next, q.version);
        return true;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
    throw new Error(`the merge queue record of ${repo} kept changing: gave up`);
  }
}
