import { RunRequest, type AgentJob, type Executor, type RunHandle, type RunReport } from "../ports";

/** Fake executor: runs complete on the next status() call unless scripted otherwise. */
export class InMemoryExecutor implements Executor {
  readonly started = new Map<string, RunRequest>();
  readonly reports = new Map<string, RunReport>();
  /** Test seam (AI-1495): a run's agent job; none set reads as started. */
  readonly jobs = new Map<string, AgentJob>();
  /** How often each run was dispatched, so a start after a cancel is a new executor run. */
  private readonly dispatches = new Map<string, number>();

  async start(req: RunRequest): Promise<RunHandle> {
    const parsed = RunRequest.parse(req);
    const cancelled = this.reports.get(parsed.runId)?.status === "cancelled";
    if (this.started.has(parsed.runId) && !cancelled) {
      // Idempotent by runId: a retried dispatch must not start a second run.
      return this.handleFor(parsed.runId);
    }
    this.started.set(parsed.runId, parsed);
    this.dispatches.set(parsed.runId, (this.dispatches.get(parsed.runId) ?? 0) + 1);
    this.reports.set(parsed.runId, {
      runId: parsed.runId,
      status: "running",
      summary: null,
      pullRequestUrl: null,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      costIsEstimate: false,
    });
    return this.handleFor(parsed.runId);
  }

  async status(handle: RunHandle): Promise<RunReport> {
    const report = this.reports.get(handle.runId);
    if (!report) throw new Error(`unknown run: ${handle.runId}`);
    return structuredClone(report);
  }

  async agentJob(handle: RunHandle): Promise<AgentJob> {
    return this.jobs.get(handle.runId) ?? { state: "started", queuedSince: null };
  }

  async cancel(handle: RunHandle): Promise<void> {
    const report = this.reports.get(handle.runId);
    if (!report) throw new Error(`unknown run: ${handle.runId}`);
    if (report.status === "running" || report.status === "queued") report.status = "cancelled";
  }

  /** Test helper: finish a run. */
  complete(runId: string, patch: Partial<RunReport> = {}): void {
    const report = this.reports.get(runId);
    if (!report) throw new Error(`unknown run: ${runId}`);
    Object.assign(report, { status: "succeeded", ...patch });
  }

  private handleFor(runId: string): RunHandle {
    const n = this.dispatches.get(runId) ?? 1;
    const externalId = n === 1 ? `fake-${runId}` : `fake-${runId}-${n}`;
    return { runId, externalId, url: null, executor: null };
  }
}
