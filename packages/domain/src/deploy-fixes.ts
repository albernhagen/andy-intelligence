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
 * workflow (`.github/workflows/deploy.yml`, the same file in every `cloud-run` project) finishing
 * `failure` or `timed_out` on the default branch files one `bug` ticket, "Fix deploy: <job>
 * failed", moves it to Ready and starts its build, like a red main's fix.
 *
 * The signal is the code host's `workflow_run` event, not the deploy's own report: a deploy that
 * stops before its deploy job (the image scan) never reports. Only `push` and
 * `workflow_dispatch` runs count; neither can come from a fork.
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
export const SAFE_RUN_ID = /^[0-9]{1,20}$/;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "deploy-fixes", ...fields }));
}

const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).slice(0, 500);

/** A finished deploy run on `repo`'s default branch: `failed`, `succeeded`, or null (not one). */
export function deployOutcome(
  repo: string,
  project: Pick<Project, "deployKind">,
  run: WorkflowRun,
): "failed" | "succeeded" | null {
  if (project.deployKind !== "cloud-run") return null;
  if (run.path !== DEPLOY_WORKFLOW_PATH || run.onDefaultBranch !== true) return null;
  if (run.status !== "completed" || !TRIGGERS.has(run.trigger)) return null;
  if (!SAFE_REPO.test(repo) || !SAFE_SHA.test(run.headSha) || !SAFE_RUN_ID.test(run.id)) {
    return null;
  }
  if (run.conclusion === "success") return "succeeded";
  return run.conclusion && FAILED.has(run.conclusion) ? "failed" : null;
}

/** The run's own page: built from the repo and id, never taken from the event. */
export const runUrl = (repo: string, runId: string) =>
  `https://github.com/${repo}/actions/runs/${runId}`;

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

/** The fix ticket: a small bug, built by an agent, with links only (no log text). */
export function deployFixTicket(
  repo: string,
  sha: string,
  runId: string,
  jobs: readonly FailedJob[],
): NewTicket {
  const names = safeChecks(jobs.map((j) => j.name));
  const named = jobs.filter((j) => names.includes(j.name));
  const short = sha.slice(0, 12);
  const commit = `https://github.com/${repo}/commit/${sha}`;
  const run = runUrl(repo, runId);
  return {
    type: "bug",
    title: deployFixTitle(named.map((j) => j.name)),
    body: [
      `The deploy workflow failed on the default branch of ${repo} at [${short}](${commit}): ${run}. Nothing merged since the last good deploy is live until a deploy succeeds.`,
      repoLine(repo),
      `Failed commit: ${sha}`,
      `Failed run: ${run}`,
      [
        "Failed jobs:",
        ...(named.length > 0 ? named.map((j) => `- \`${j.name}\`: ${j.url}`) : [`- ${run}`]),
      ].join("\n"),
      "Read the failed job's log, find the cause on main, and fix it with the smallest change on a branch from the latest main. Don't skip or weaken the image scan or any other step, don't use the deploy's break-glass input, and don't raise timeouts alone. A new vulnerability: update the base image or package that carries it. A cause outside the repo (a cloud outage, a missing secret, variable or permission): report it as a blocker instead of changing code.",
    ].join("\n\n"),
    acceptanceCriteria: [
      "When this fix merges, the deploy workflow shall succeed on the default branch",
      "No scan, check or deploy step is skipped or weakened to make it pass",
    ],
    size: "S",
    sizeReason: "One failed deploy run; the job log names the failure.",
    overrides: { assignee: "agent" },
  };
}

export class DeployFixes {
  constructor(
    private readonly host: Pick<CodeHost, "listHeadChecks">,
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
      if (outcome === "failed") await this.failed(project.id, repo, run);
      else await this.succeeded(repo, run);
    } catch (err) {
      log("ERROR", `deploy ${outcome}: fix bookkeeping failed`, {
        repo,
        runId: run.id,
        error: errorText(err),
      });
    }
  }

  private async failed(projectId: string, repo: string, run: WorkflowRun): Promise<void> {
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
      deployFixTicket(repo, run.headSha, run.id, jobs),
      "system",
    );
    await this.record(repo, claim, ticket);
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
    await this.tracker.addComment(
      ticket.projectId,
      ticket.id,
      `The deploy failed again at ${run.headSha.slice(0, 12)}${names}: ${runUrl(repo, run.id)}. No second fix task starts while this ticket is open.`,
      "system",
    );
    log("INFO", "deploy failed again: fix ticket open", {
      repo,
      runId: run.id,
      ticket: ticket.key,
    });
  }

  /** Stores the filed (or reused) ticket over this filing's claim. */
  private async record(repo: string, claim: DeployFix, ticket: Pick<Ticket, "id" | "key">) {
    await this.write(repo, (q) =>
      q.deployFix?.runId === claim.runId && q.deployFix.ticketId === null
        ? { ...q, deployFix: { ...claim, ticketId: ticket.id, key: ticket.key } }
        : null,
    );
  }

  /** A good deploy: the streak's fix ticket gets one note. One record read when there's none. */
  private async succeeded(repo: string, run: WorkflowRun): Promise<void> {
    const fix = (await this.store.get(repo)).deployFix;
    if (!fix?.ticketId || fix.recovered) return;
    const marked = await this.write(repo, (q) =>
      q.deployFix?.ticketId === fix.ticketId && !q.deployFix.recovered
        ? { ...q, deployFix: { ...q.deployFix, recovered: true } }
        : null,
    );
    if (!marked) return;
    const ticket = await this.tracker.getTicket(fix.projectId, fix.ticketId);
    if (!ticket || ticket.archived) return;
    const where = `${run.headSha.slice(0, 12)}: ${runUrl(repo, run.id)}`;
    const open = !STREAK_OVER.has(ticket.stage);
    await this.tracker.addComment(
      fix.projectId,
      fix.ticketId,
      open
        ? `The deploy succeeded at ${where}, before this fix merged. If nothing is left to fix, cancel this ticket and close its PR; if the failure can come back, keep it and fix the cause.`
        : `The deploy succeeded at ${where}: main deploys again.`,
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
