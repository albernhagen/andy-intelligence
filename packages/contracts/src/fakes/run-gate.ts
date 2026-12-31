import type { RunApproval, WaitingWorkflowRun } from "../entities";
import type { CodeHost } from "../ports/code-host";

export interface FakeWaitingRun {
  repo: string;
  waitingSince: string;
  prNumbers: number[];
  environments: string[];
}

export interface FakeRunGateAnswer {
  repo: string;
  runId: string;
  environment: string;
  approved: boolean;
  comment: string;
}

/** What the fake needs from its code host: its repos and its workflow runs. */
export interface FakeRunGateHost extends Pick<CodeHost, "getRepo" | "getWorkflowRun"> {
  readonly workflowRuns: Map<string, unknown>;
}

/**
 * The in-memory code host's secrets check (AI-1113): the answers posted, in order, and the runs
 * waiting on a deployment check (AI-1276), by run ID, with the environments each waits on. A
 * second answer for one run and environment is refused; answering a run's last environment
 * removes it from the waiting runs.
 */
export class FakeRunGate {
  readonly answers: FakeRunGateAnswer[] = [];
  readonly waiting = new Map<string, FakeWaitingRun>();
  /** AI-1451: reviewers' answers, by run ID. */
  readonly approvals = new Map<string, RunApproval[]>();

  constructor(private readonly host: FakeRunGateHost) {}

  async answer(
    fullName: string,
    runId: string,
    environment: string,
    approved: boolean,
    comment: string,
  ): Promise<boolean> {
    const repo = await this.host.getRepo(fullName);
    if (!repo || !this.host.workflowRuns.has(runId)) return false;
    if (this.answers.some((a) => a.runId === runId && a.environment === environment)) return false;
    this.answers.push({ repo: repo.fullName, runId, environment, approved, comment });
    const w = this.waiting.get(runId);
    if (w) {
      w.environments = w.environments.filter((e) => e !== environment);
      if (w.environments.length === 0) this.waiting.delete(runId);
    }
    return true;
  }

  async list(fullName: string, max: number): Promise<WaitingWorkflowRun[] | null> {
    if (!(await this.host.getRepo(fullName))) return null;
    return [...this.waiting.entries()]
      .filter(([, w]) => w.repo.toLowerCase() === fullName.toLowerCase())
      .sort(([, a], [, b]) => b.waitingSince.localeCompare(a.waitingSince))
      .slice(0, max)
      .map(([id, w]) => ({ id, waitingSince: w.waitingSince, prNumbers: [...w.prNumbers] }));
  }

  async environments(fullName: string, runId: string): Promise<string[] | null> {
    const w = this.waiting.get(runId);
    return w && w.repo.toLowerCase() === fullName.toLowerCase() ? [...w.environments] : null;
  }

  async listApprovals(fullName: string, runId: string): Promise<RunApproval[] | null> {
    if (!(await this.host.getWorkflowRun(fullName, runId))) return null;
    return structuredClone(this.approvals.get(runId) ?? []);
  }
}
