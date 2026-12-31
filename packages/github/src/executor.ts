import type {
  AgentJob,
  CodeHost,
  Executor,
  RunHandle,
  RunReport,
  RunRequest,
  RunStatus,
  WorkflowJob,
  WorkflowRun,
} from "@andy/contracts";
import { RunRequest as RunRequestSchema } from "@andy/contracts";

/**
 * The repo whose `claude-executor.yml` every agent task runs (ADR-0096): a registered project's
 * `agent-run.yml` calls it at `main`, so the OIDC `job_workflow_ref` is always this repo's
 * workflow on `main`, whichever repo the task runs in.
 */
export const PLATFORM_REPO = "albernhagen/andy-intelligence";

/** The per-project caller workflow the control plane dispatches (`.github/workflows/`). */
export const AGENT_RUN_WORKFLOW = "agent-run.yml";

/**
 * The platform's reusable workflow every Claude Code run must execute (§9 agent callback
 * auth): a callback whose OIDC `job_workflow_ref` differs is refused.
 */
export const CLAUDE_EXECUTOR_REF = `${PLATFORM_REPO}/.github/workflows/claude-executor.yml@refs/heads/main`;

/** Workflow input values for the run's credential (the workflow picks the secret). */
export const CREDENTIAL_INPUT = { subscription: "subscription", pay_per_use: "api_key" } as const;

/**
 * Executor for Claude Code on GitHub Actions (ARCHITECTURE §7.2): `start` dispatches the
 * project's `agent-run.yml` with only the run ID and the credential kind as inputs (inputs are
 * public in public repos). The workflow fetches its instructions and reports back over the
 * OIDC-authenticated callback; this adapter never sees the result directly.
 */
export class ClaudeCodeActionsExecutor implements Executor {
  /** Dispatches made by this instance; makes a retried `start` idempotent. */
  private readonly started = new Map<string, RunHandle>();

  constructor(
    private readonly host: CodeHost,
    private readonly options: { workflow?: string; executorRef?: string } = {},
  ) {}

  async start(req: RunRequest): Promise<RunHandle> {
    const parsed = RunRequestSchema.parse(req);
    const previous = this.started.get(parsed.runId);
    if (previous) return previous;
    // The push grant accepts only a caller on `main` (ADR-0096), so a repo whose default branch
    // differs could run its agent but never publish: refuse it before dispatch.
    const repo = await this.host.getRepo(parsed.projectRef);
    if (repo && repo.defaultBranch !== "main") {
      throw new Error(
        `agent tasks need the default branch to be main (ADR-0096); ${repo.fullName} uses ${repo.defaultBranch}`,
      );
    }
    const dispatch = await this.host.dispatchWorkflow(
      parsed.projectRef,
      this.options.workflow ?? AGENT_RUN_WORKFLOW,
      { run_id: parsed.runId, credential: CREDENTIAL_INPUT[parsed.billingType] },
    );
    if (!dispatch)
      throw new Error(`GitHub isn't connected or the App isn't installed on ${parsed.projectRef}`);
    const handle: RunHandle = {
      runId: parsed.runId,
      externalId: dispatch.id,
      url: dispatch.url,
      executor: {
        repo: parsed.projectRef,
        ref: this.options.executorRef ?? CLAUDE_EXECUTOR_REF,
        externalId: dispatch.id,
      },
    };
    this.started.set(parsed.runId, handle);
    return handle;
  }

  async status(handle: RunHandle): Promise<RunReport> {
    const repo = handle.executor?.repo;
    const run = repo ? await this.host.getWorkflowRun(repo, handle.externalId) : null;
    return {
      runId: handle.runId,
      status: run ? toRunStatus(run) : "failed",
      summary: run ? null : "the workflow run was not found",
      pullRequestUrl: null,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      costIsEstimate: false,
    };
  }

  async agentJob(handle: RunHandle): Promise<AgentJob> {
    const repo = handle.executor?.repo;
    const jobs = repo ? await this.host.listRunJobs(repo, handle.externalId) : null;
    // A run GitHub doesn't know never starts and never ends here: its deadline check settles it.
    if (!repo || !jobs) return { state: "pending", queuedSince: null };
    if (jobs.length === 0) {
      // GitHub ends a run it can't start (`startup_failure`) with no jobs: it is over, not queued,
      // so it isn't dispatched again here; its deadline check records the failure.
      const run = await this.host.getWorkflowRun(repo, handle.externalId);
      if (run?.status === "completed") return { state: "started", queuedSince: null };
    }
    return agentJobOf(jobs);
  }

  async cancel(handle: RunHandle): Promise<void> {
    // AI-1495: a cancelled run may be dispatched again under the same run ID.
    this.started.delete(handle.runId);
    if (handle.executor) await this.host.cancelWorkflowRun(handle.executor.repo, handle.externalId);
  }
}

/** The jobs of `claude-executor.yml` the agent works in: `preview` for a preview check. */
const AGENT_JOBS = ["agent", "preview"];

const isAgentJob = (job: WorkflowJob) =>
  AGENT_JOBS.some((name) => job.name === name || job.name.endsWith(` / ${name}`));

/**
 * AI-1495: where the agent's job stands, from its run's jobs. GitHub lists a job once the jobs it
 * needs are done, so before that the first job (`context`) decides. No jobs at all, on a run that
 * isn't over: it waits behind another one of the same task, which is waiting too.
 */
export function agentJobOf(jobs: readonly WorkflowJob[]): AgentJob {
  if (jobs.length === 0) return { state: "queued", queuedSince: null };
  const listed = jobs.filter(isAgentJob);
  const agent = listed.find((j) => !j.skipped);
  // Both skipped: the context job failed, and only the report is left.
  if (!agent && listed.length === AGENT_JOBS.length) return { state: "started", queuedSince: null };
  const job = agent ?? jobs.find((j) => !isAgentJob(j) && j.status !== "completed");
  if (job?.status === "queued") return { state: "queued", queuedSince: job.createdAt };
  const started = agent && (agent.status === "in_progress" || agent.status === "completed");
  return { state: started ? "started" : "pending", queuedSince: null };
}

function toRunStatus(run: WorkflowRun): RunStatus {
  if (run.status === "queued") return "queued";
  if (run.status === "in_progress") return "running";
  if (run.conclusion === "success") return "succeeded";
  if (run.conclusion === "cancelled") return "cancelled";
  return "failed";
}
