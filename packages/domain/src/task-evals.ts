import {
  TASK_EVAL_LIMITS,
  TaskEvalCase,
  WorkTrackerError,
  type CodeHost,
  type EventActor,
  type Project,
  type QuotaSource,
  type Run,
  type RunStore,
  type StartTaskEvalsRequest,
  type TaskEvalCaseResult,
  type TaskEvalRun,
  type TaskEvalStore,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { requireCan } from "./permissions";
import { quotaStatus, readingsForDispatch } from "./quota";
import type { RunService } from "./runs";

/**
 * Task evals (AI-700, ADR-0245). A run replays at most five past tickets, one at a time, each as
 * a real agent task of its step on its own project (`RunService.startEvalCase`), on the
 * subscription only. Before each case it reads the subscription's quota: at the 80% reserve the
 * run stops and the cases not started are skipped, with the reason. One run at a time.
 *
 * Cases are files in `platform/evals/tasks/` on the platform repo's default branch, read when a
 * run starts and again when each case starts. A case's result is provisional until AI-701's
 * graders: it passes when its task finished without a failure, a cap or a blocker.
 */

export const TASK_EVAL_CASES_DIR = "platform/evals/tasks";

/** What starting a run needs to read the case files. */
export type CaseReader = Pick<CodeHost, "getRepo" | "listFiles" | "readFile">;

/** A case file, checked; or why it can't be used. */
export type LoadedCase = { id: string; case: TaskEvalCase } | { id: string; problem: string };

/** The case files on the platform repo's default branch, by id, checked; at most the cap. */
export async function loadTaskEvalCases(codeHost: CaseReader, repo: string): Promise<LoadedCase[]> {
  const info = await codeHost.getRepo(repo);
  if (!info)
    throw new DomainError("code_host_unavailable", `can't read ${repo} to find the eval cases`);
  const files = (await codeHost.listFiles(repo, TASK_EVAL_CASES_DIR, info.defaultBranch)) ?? [];
  const ids = files
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort()
    .slice(0, TASK_EVAL_LIMITS.caseFiles);
  return Promise.all(
    ids.map(async (id): Promise<LoadedCase> => {
      const text = await codeHost.readFile(
        repo,
        `${TASK_EVAL_CASES_DIR}/${id}.json`,
        info.defaultBranch,
      );
      return parseCase(id, text);
    }),
  );
}

/** One case file's text, checked: its `id` must be its file name. */
export function parseCase(id: string, text: string | null): LoadedCase {
  if (text === null) return { id, problem: "the case file is gone" };
  if (text.length > TASK_EVAL_LIMITS.caseBytes) {
    return { id, problem: `the case file is over ${TASK_EVAL_LIMITS.caseBytes} bytes` };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { id, problem: "the case file isn't JSON" };
  }
  const parsed = TaskEvalCase.safeParse(json);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return {
      id,
      problem: `the case file doesn't match the case format (${first?.path.join(".") ?? "root"}: ${first?.message ?? "invalid"})`,
    };
  }
  if (parsed.data.id !== id) return { id, problem: "the case's id isn't its file name" };
  return { id, case: parsed.data };
}

const QUOTA_STOP =
  "The subscription reached its 80% quota reserve, so the cases not started were skipped.";

const RIVAL_STOP = "Another eval run started at the same time, so this one stopped.";

export class TaskEvalService {
  constructor(
    private readonly store: TaskEvalStore,
    private readonly runs: Pick<RunService, "startEvalCase">,
    private readonly tracker: Pick<WorkTracker, "listProjects" | "getProject">,
    private readonly codeHost: CaseReader | null,
    private readonly quota: QuotaSource | null,
    /** The repo whose default branch holds the case files (the platform's own). */
    private readonly casesRepo: string,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => crypto.randomUUID(),
    /** Reads a case's agent task, so a run whose end was never recorded can be settled. */
    private readonly tasks: Pick<RunStore, "get"> | null = null,
  ) {}

  /** The latest runs, newest first. Owner only: they name every project's tickets. */
  async list(actor: EventActor): Promise<TaskEvalRun[]> {
    requireCan(actor, "start_task_evals", null);
    return this.store.listRecent(TASK_EVAL_LIMITS.listed);
  }

  /**
   * Starts a run of the chosen cases (all, up to the cap, when none are named) and its first
   * case. Refused while another run is in flight, or when no case can be read.
   */
  async start(
    actor: EventActor,
    request: StartTaskEvalsRequest,
    trigger = "Started by hand",
  ): Promise<TaskEvalRun> {
    requireCan(actor, "start_task_evals", null);
    if (!this.codeHost) {
      throw new DomainError(
        "executor_unavailable",
        "nowhere to read the cases: connect GitHub first",
      );
    }
    await this.settleEndedCases();
    const recent = await this.store.listRecent(TASK_EVAL_LIMITS.listed);
    if (recent.some((r) => r.status === "running")) {
      throw new DomainError("run_limit", "an eval run is already in flight: wait for it to end");
    }
    const loaded = await loadTaskEvalCases(this.codeHost, this.casesRepo);
    const wanted = request.cases.length > 0 ? new Set(request.cases) : null;
    const unknown = request.cases.filter((id) => !loaded.some((l) => l.id === id));
    if (unknown.length > 0) {
      throw new DomainError("invalid_reference", `no eval case named ${unknown.join(", ")}`);
    }
    const chosen = loaded
      .filter((l) => !wanted || wanted.has(l.id))
      .slice(0, TASK_EVAL_LIMITS.casesPerRun);
    const usable = chosen.flatMap((l) => ("case" in l ? [l.case] : []));
    if (usable.length === 0) {
      const why = chosen.map((l) => ("problem" in l ? `${l.id}: ${l.problem}` : "")).join("; ");
      throw new DomainError(
        "not_acceptable",
        `no usable eval case in ${TASK_EVAL_CASES_DIR}${why ? ` (${why})` : ""}`,
      );
    }
    const at = this.now().toISOString();
    const run = await this.store.put(
      {
        id: this.newId(),
        status: "running",
        startedBy: actor,
        trigger: trigger.slice(0, TASK_EVAL_LIMITS.reason),
        cases: usable.map((c): TaskEvalCaseResult => ({
          caseId: c.id,
          step: c.step,
          project: c.project,
          ticketKey: c.ticket.key,
          state: "waiting",
          runId: null,
          projectId: null,
          model: null,
          effort: null,
          costUsd: null,
          turns: null,
          capped: null,
          blocked: null,
          failureCause: null,
          reason: null,
        })),
        stopReason: null,
        createdAt: at,
        updatedAt: at,
        endedAt: null,
      },
      null,
    );
    // Two starts at once both pass the in-flight check: the later one (by time, then id) stops
    // itself before starting a case, so one run is in flight.
    const rivals = (await this.store.listRecent(TASK_EVAL_LIMITS.listed)).filter(
      (r) => r.status === "running" && r.id !== run.id,
    );
    if (
      rivals.some(
        (r) => r.createdAt < run.createdAt || (r.createdAt === run.createdAt && r.id < run.id),
      )
    ) {
      const stopped = this.stamp(run);
      return this.store.put(
        {
          ...run,
          status: "stopped",
          stopReason: RIVAL_STOP,
          cases: run.cases.map((c) => ({ ...c, state: "skipped", reason: RIVAL_STOP })),
          updatedAt: stopped,
          endedAt: stopped,
        },
        run.updatedAt,
      );
    }
    return this.advance(run);
  }

  /**
   * Records each running case whose agent task already ended (or is gone), so a lost or
   * conflicting end never leaves a run in flight for good and blocks every later run.
   */
  private async settleEndedCases(): Promise<void> {
    if (!this.tasks) return;
    const running = (await this.store.listRecent(TASK_EVAL_LIMITS.listed)).filter(
      (r) => r.status === "running",
    );
    for (const run of running) {
      for (const c of run.cases) {
        if (c.state !== "running" || !c.runId) continue;
        const task = await this.tasks.get(c.runId);
        if (task && (task.status === "queued" || task.status === "running")) continue;
        const runId = c.runId;
        await this.record(run.id, c.caseId, runId, (found) =>
          task
            ? resultOf(found, task)
            : { ...found, state: "failed", reason: "The agent task for this case can't be found." },
        );
      }
    }
  }

  /** An eval task ended (reported, or ended by the watchdog): records it, then the next case. */
  async ended(task: Run): Promise<void> {
    const ref = task.evalCase;
    if (!ref) return;
    await this.record(ref.evalRunId, ref.caseId, task.id, (found) => resultOf(found, task));
  }

  /**
   * Writes a running case's result, then starts the next case. One retry on a conflict; a write
   * still lost is settled by the next start (`settleEndedCases`).
   */
  private async record(
    evalRunId: string,
    caseId: string,
    taskId: string,
    result: (found: TaskEvalCaseResult) => TaskEvalCaseResult,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const run = await this.store.get(evalRunId);
      if (!run) return;
      const i = run.cases.findIndex((c) => c.caseId === caseId && c.runId === taskId);
      const found = run.cases[i];
      if (!found || found.state !== "running") return;
      const cases = [...run.cases];
      cases[i] = result(found);
      try {
        const saved = await this.store.put(
          { ...run, cases, updatedAt: this.stamp(run) },
          run.updatedAt,
        );
        await this.advance(saved);
        return;
      } catch (err) {
        if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
  }

  /**
   * Starts the next waiting case, or ends the run. A case that can't start fails with the
   * reason and the next one is tried; at the quota reserve the rest are skipped.
   */
  private async advance(run: TaskEvalRun): Promise<TaskEvalRun> {
    let current = run;
    for (;;) {
      if (current.status !== "running") return current;
      if (current.cases.some((c) => c.state === "running")) return current;
      const i = current.cases.findIndex((c) => c.state === "waiting");
      const next = current.cases[i];
      if (!next) {
        return this.store.put(
          {
            ...current,
            status: "finished",
            updatedAt: this.stamp(current),
            endedAt: this.stamp(current),
          },
          current.updatedAt,
        );
      }
      if (await this.atQuotaReserve()) {
        const at = this.stamp(current);
        return this.store.put(
          {
            ...current,
            status: "stopped",
            stopReason: QUOTA_STOP,
            cases: current.cases.map((c) =>
              c.state === "waiting" ? { ...c, state: "skipped", reason: QUOTA_STOP } : c,
            ),
            updatedAt: at,
            endedAt: at,
          },
          current.updatedAt,
        );
      }
      let patch: Partial<TaskEvalCaseResult>;
      try {
        const { evalCase, project } = await this.caseToStart(next.caseId, next.project);
        const task = await this.runs.startEvalCase(current.id, evalCase, project);
        patch = {
          state: "running",
          runId: task.id,
          projectId: project.id,
          model: task.route.model,
          effort: task.route.effort ?? null,
        };
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        patch = {
          state: "failed",
          reason: `Couldn't start: ${err.message}`.slice(0, TASK_EVAL_LIMITS.reason),
        };
      }
      const cases = [...current.cases];
      cases[i] = { ...next, ...patch };
      current = await this.store.put(
        { ...current, cases, updatedAt: this.stamp(current) },
        current.updatedAt,
      );
    }
  }

  /** The case, read again from the default branch, and its project by key. */
  private async caseToStart(
    id: string,
    projectKey: string,
  ): Promise<{ evalCase: TaskEvalCase; project: Project }> {
    const repo = this.casesRepo;
    const codeHost = this.codeHost;
    if (!codeHost) throw new DomainError("code_host_unavailable", "the code host isn't connected");
    const info = await codeHost.getRepo(repo);
    const text = info
      ? await codeHost.readFile(repo, `${TASK_EVAL_CASES_DIR}/${id}.json`, info.defaultBranch)
      : null;
    const loaded = parseCase(id, text);
    if ("problem" in loaded) throw new DomainError("invalid_reference", loaded.problem);
    const listed = (await this.tracker.listProjects()).find((p) => p.key === projectKey);
    const project = listed ? await this.tracker.getProject(listed.id) : null;
    if (!project) throw new DomainError("invalid_reference", `there is no project ${projectKey}`);
    return { evalCase: loaded.case, project };
  }

  private async atQuotaReserve(): Promise<boolean> {
    if (!this.quota) return false;
    const now = this.now();
    const readings = readingsForDispatch(await this.quota.latest("claude-sub"), now);
    return quotaStatus("claude-sub", readings, now).level === "pause";
  }

  /** A write's stamp: now, but always after the stored one, so each write changes it. */
  private stamp(run: TaskEvalRun): string {
    const now = this.now().getTime();
    const last = Date.parse(run.updatedAt);
    return new Date(Math.max(now, last + 1)).toISOString();
  }
}

/** A finished eval task's numbers on its case (provisional pass until AI-701's graders). */
export function resultOf(c: TaskEvalCaseResult, task: Run): TaskEvalCaseResult {
  const cause = task.failure?.cause ?? null;
  const capped = cause === "turn_limit" || cause === "timeout";
  const blocked = task.blockers.length > 0;
  const passed = task.status === "succeeded" && !capped && !blocked;
  return {
    ...c,
    state: passed ? "passed" : "failed",
    costUsd: task.costUsd,
    turns: task.usage?.turns ?? null,
    capped,
    blocked,
    failureCause: cause,
    reason: passed
      ? null
      : (task.error ?? (blocked ? "It reported a blocker." : `It ended ${task.status}.`)).slice(
          0,
          TASK_EVAL_LIMITS.reason,
        ),
  };
}
