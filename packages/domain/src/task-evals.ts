import {
  type AddTaskEvalCaseResponse,
  type CatalogModelEval,
  TASK_EVAL_LIMITS,
  notFound,
  type TaskEvalCase,
  WorkTrackerError,
  type CommitCheck,
  type EventActor,
  type Project,
  type QuotaSource,
  type Run,
  type RunStore,
  type StartTaskEvalsRequest,
  type TaskEvalCandidate,
  type TaskEvalCaseResult,
  type TaskEvalRun,
  type TaskEvalStore,
  type TaskEvalVerdict,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { TASK_EVAL_CASES_DIR, loadTaskEvalCases, parseCase } from "./task-eval-case-files";
import { isConflict, writeCase } from "./task-eval-case-writes";
import {
  asComparison,
  comparisonProblem,
  comparisonRouteOf,
  comparisonScores,
} from "./task-eval-comparisons";
import { anyCasePassed, evalRunsLink } from "./task-eval-checks";
import { addCaseFromTask } from "./task-eval-task-cases";
import { gradeOf, secondsOf } from "./task-eval-grades";
import { harnessOf } from "./task-eval-harness";
import {
  type EvalCodeHost,
  type EvalPullRequest,
  type PrRunDeps,
  prFieldsOf,
  prTrigger,
  prUpdated,
  runCheck,
  startWaitingPr,
} from "./task-eval-prs";
import { requireCan } from "./permissions";
import { quotaStatus, readingsForDispatch } from "./quota";
import type { RunService } from "./runs";
import { newEvalRun } from "./task-eval-run-record";
import {
  WEEKLY_EVAL_TRIGGER,
  type WeeklyEvalOutcome,
  type WeeklyRegressionFiler,
  fileIfRegressed,
  startWeeklyRun,
} from "./task-eval-weekly";

/**
 * Task evals (AI-700, ADR-0245). A run replays at most five past tickets, one at a time, each as
 * a real agent task of its step on its own project (`RunService.startEvalCase`), on the
 * subscription only. Before each case it reads the subscription's quota: at the 80% reserve the
 * run stops and the cases not started are skipped, with the reason. One run at a time.
 *
 * Cases are files in `platform/evals/tasks/` on the platform repo's default branch, read when a
 * run starts and again when each case starts (`task-eval-case-files.ts`). A case passes when its
 * task finished without a failure or cap and its graders passed (AI-701; AI-1154: not a blocker).
 */

const QUOTA_STOP =
  "The subscription reached its 80% quota reserve, so the cases not started were skipped.";

const RIVAL_STOP = "Another eval run started at the same time, so this one stopped.";

export class TaskEvalService {
  /** AI-1163: files the flagged ticket when a weekly run scores worse; null: none filed. */
  private regressionFiler: WeeklyRegressionFiler | null = null;

  constructor(
    private readonly store: TaskEvalStore,
    private readonly runs: Pick<RunService, "startEvalCase">,
    private readonly tracker: Pick<WorkTracker, "listProjects" | "getProject" | "getTicket">,
    private readonly codeHost: EvalCodeHost | null,
    private readonly quota: QuotaSource | null,
    /** The repo whose default branch holds the case files (the platform's own). */
    private readonly casesRepo: string,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => crypto.randomUUID(),
    /** Reads a case's agent task, so a run whose end was never recorded can be settled. */
    private readonly tasks: Pick<RunStore, "get"> | null = null,
    /** AI-885: the web app's origin, for the `task-evals` check's link to the runs; https only. */
    private readonly appUrl: string | null = null,
  ) {}

  /** AI-1163: set once the ticket service exists (services wiring). */
  setRegressionFiler(filer: WeeklyRegressionFiler | null): void {
    this.regressionFiler = filer;
  }

  /** The latest runs, newest first. Owner only: they name every project's tickets. */
  async list(actor: EventActor): Promise<TaskEvalRun[]> {
    requireCan(actor, "start_task_evals", null);
    return this.store.listRecent(TASK_EVAL_LIMITS.listed);
  }

  /** AI-944: the cases recorded from fixed failures, newest first. Owner only, as `list`. */
  async listCases(actor: EventActor): Promise<TaskEvalCandidate[]> {
    requireCan(actor, "start_task_evals", null);
    return this.store.listCandidates(TASK_EVAL_LIMITS.casesListed);
  }

  /**
   * AI-1195 (ADR-0530): adds a past agent task of `projectId` as an active case, pinned to the
   * commit it started from. Owner only. Refused, with the reason, for an eval task, a step a case
   * can't replay (only build, refine, fix), a task still running or without a recorded starting
   * commit, and one already an active case. Over the project's cap, the oldest active case
   * retires, and `message` says which.
   */
  async addCaseFromTask(
    actor: EventActor,
    projectId: string,
    runId: string,
  ): Promise<AddTaskEvalCaseResponse> {
    if (!this.tasks) throw notFound("run", runId);
    const deps = { store: this.store, tasks: this.tasks, tracker: this.tracker, now: this.now };
    return addCaseFromTask(deps, actor, projectId, runId);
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
    return this.begin(actor, request, trigger);
  }

  /**
   * AI-703: the weekly model refresh moved aliases to new versions: one run of every case (up to
   * the cap), started by the system, the rule's own permission (no owner action). Returns what
   * the price-confirm item shows: the run's id, or why none started; null when nothing moved.
   * Never throws for a refused start: the refresh has already saved its moves.
   */
  async startOnAliasMoves(
    moves: readonly { alias: string; from: string; to: string }[],
  ): Promise<CatalogModelEval | null> {
    if (moves.length === 0) return null;
    const trigger = `Model alias moved: ${moves.map((m) => `${m.alias} ${m.from} → ${m.to}`).join("; ")}`;
    try {
      const run = await this.begin("system", { cases: [] }, trigger);
      return {
        runId: run.id,
        note:
          run.status === "stopped"
            ? (run.stopReason ?? "The eval run stopped.").slice(0, 300)
            : null,
      };
    } catch (err) {
      if (!(err instanceof DomainError)) throw err;
      return { runId: null, note: `No eval run started: ${err.message}`.slice(0, 300) };
    }
  }

  /** AI-1163: the weekly run on main (`startWeeklyRun`). */
  async startWeekly(): Promise<WeeklyEvalOutcome> {
    if (this.codeHost) await this.settleEndedCases();
    return startWeeklyRun({
      store: this.store,
      codeHost: this.codeHost,
      repo: this.casesRepo,
      now: this.now,
      newId: this.newId,
      atQuotaReserve: () => this.atQuotaReserve(),
      lastMain: lastMainRunOf,
      begin: () => this.begin("system", { cases: [] }, WEEKLY_EVAL_TRIGGER, null, true),
    });
  }

  private async begin(
    actor: EventActor,
    request: StartTaskEvalsRequest,
    trigger: string,
    /** AI-884: a PR run's PR and head, and the PRs it holds for after it ends. */
    pr: { number: number; headSha: string; waiting: number[]; testsChange: boolean } | null = null,
    /** AI-1163: the weekly run on main. */
    weekly = false,
  ): Promise<TaskEvalRun> {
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
    // AI-1193: a comparison runs each case once per configuration, within its own cap.
    const configurations = request.configurations ?? [];
    const refusal = comparisonProblem(configurations, usable.length);
    if (refusal) throw new DomainError("invalid_field", refusal);
    const harness = pr
      ? { branch: null, harnessSha: pr.headSha }
      : await harnessOf(this.codeHost, this.casesRepo, request.branch ?? null);
    const at = this.now().toISOString();
    const run = await this.store.put(
      {
        ...asComparison(newEvalRun(this.newId(), actor, trigger, usable, at), configurations),
        ...harness, // harnessSha, and branch (AI-883)
        ...prFieldsOf(pr),
        weekly,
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
    await this.postRunCheck(run, false);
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
      if (run.cases.some((c) => c.state === "running" && !c.runId)) await this.dropStaleClaims(run);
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
   * Writes a running case's result, then starts what waits or ends the run. Cases run at once
   * (AI-1154), so their ends can race: the result write retries on a conflict (a write still lost
   * is settled by the next start, `settleEndedCases`), then `advanceLatest` reads the run afresh.
   */
  private async record(
    evalRunId: string,
    caseId: string,
    taskId: string,
    result: (found: TaskEvalCaseResult) => TaskEvalCaseResult,
  ): Promise<void> {
    for (let attempt = 0; attempt <= TASK_EVAL_LIMITS.comparisonTasks; attempt++) {
      const run = await this.store.get(evalRunId);
      if (!run) return;
      const i = run.cases.findIndex((c) => c.caseId === caseId && c.runId === taskId);
      const found = run.cases[i];
      if (!found || found.state !== "running") return;
      const cases = [...run.cases];
      cases[i] = result(found);
      try {
        await this.store.put({ ...run, cases, updatedAt: this.stamp(run) }, run.updatedAt);
        break;
      } catch (err) {
        if (!isConflict(err)) throw err;
      }
    }
    await this.advanceLatest(evalRunId);
  }

  /** Advances the run as stored now; a write another case's end won is read again and retried. */
  private async advanceLatest(evalRunId: string): Promise<void> {
    for (let attempt = 0; attempt <= TASK_EVAL_LIMITS.comparisonTasks; attempt++) {
      const run = await this.store.get(evalRunId);
      if (!run) return;
      try {
        await this.advance(run);
        return;
      } catch (err) {
        if (!isConflict(err)) throw err;
      }
    }
  }

  /** A claim whose start never wrote back (the process ended): the case fails after an hour. */
  private async dropStaleClaims(run: TaskEvalRun): Promise<void> {
    if (this.now().getTime() - Date.parse(run.updatedAt) < 60 * 60_000) return;
    const reason = "Couldn't start: the start was cut off before its task was recorded.";
    for (const [i, c] of run.cases.entries()) {
      if (c.state === "running" && !c.runId) {
        await writeCase(this.store, (r) => this.stamp(r), run.id, i, { state: "failed", reason });
      }
    }
    await this.advanceLatest(run.id);
  }

  /**
   * AI-1154 (ADR-0482): starts every waiting case at once, or ends the run when none is waiting
   * or running. A case that can't start fails with the reason, except at an agent-task cap while
   * another case runs: it stays waiting and starts when a case ends. At the quota reserve the rest
   * are skipped. A case is claimed (running, no task yet) in the run record before its task
   * starts, so two case ends racing can't start one waiting case twice: the losing write conflicts
   * and its caller reads the run again.
   */
  private async advance(run: TaskEvalRun): Promise<TaskEvalRun> {
    let current = run;
    for (;;) {
      if (current.status !== "running") return current;
      const i = current.cases.findIndex((c) => c.state === "waiting");
      const next = current.cases[i];
      const running = current.cases.some((c) => c.state === "running");
      if (!next && running) return current;
      if (!next) return this.endRun(current);
      if (await this.atQuotaReserve()) {
        // AI-1154: the cases not started are skipped; the run ends once the running ones end.
        current = await this.store.put(
          {
            ...current,
            stopReason: QUOTA_STOP,
            cases: current.cases.map((c) =>
              c.state === "waiting" ? { ...c, state: "skipped", reason: QUOTA_STOP } : c,
            ),
            updatedAt: this.stamp(current),
          },
          current.updatedAt,
        );
        continue;
      }
      // Claim first: a conflict here starts nothing, and the caller reads the run again.
      const cases = [...current.cases];
      cases[i] = { ...next, state: "running", runId: null };
      current = await this.store.put(
        { ...current, cases, updatedAt: this.stamp(current) },
        current.updatedAt,
      );
      let patch: Partial<TaskEvalCaseResult>;
      try {
        const { evalCase, project } = await this.caseToStart(next.caseId, next.project);
        // AI-883: a branch run's cases read their procedure at the branch tip it started with;
        // AI-884: a PR run's, at the PR head it started with.
        const procedureSha =
          current.branch || current.pullRequest !== null ? current.harnessSha : null;
        const task = await this.runs.startEvalCase(
          current.id,
          evalCase,
          project,
          procedureSha,
          comparisonRouteOf(current, next), // AI-1193: a comparison's configuration
        );
        patch = {
          state: "running",
          runId: task.id,
          projectId: project.id,
          model: task.route.model,
          effort: task.route.effort ?? null,
        };
      } catch (err) {
        if (!(err instanceof DomainError)) {
          // AI-1157: free the claim so the run isn't held until the stale-claim sweep.
          // If the reset write fails too (the store is likely down), the start error still wins;
          // the stale-claim sweep then clears the claim.
          await writeCase(this.store, (r) => this.stamp(r), current.id, i, {
            state: "waiting",
          }).catch(() => undefined);
          throw err;
        }
        // A full cap while a started case runs (a claim holds no slot): wait for a case to end.
        if (
          err.code === "run_limit" &&
          current.cases.some((c, j) => j !== i && c.state === "running" && c.runId)
        ) {
          return writeCase(this.store, (r) => this.stamp(r), current.id, i, { state: "waiting" });
        }
        patch = {
          state: "failed",
          reason: `Couldn't start: ${err.message}`.slice(0, TASK_EVAL_LIMITS.reason),
        };
      }
      current = await writeCase(this.store, (r) => this.stamp(r), current.id, i, patch);
    }
  }

  /** Every case ended: finished with a verdict, or stopped at the reserve (no verdict). */
  private async endRun(current: TaskEvalRun): Promise<TaskEvalRun> {
    const at = this.stamp(current);
    const stopped = current.stopReason !== null;
    // AI-1193: a comparison gets its per-configuration figures, never a verdict or a baseline.
    const comparing = current.configurations.length > 0;
    const routeKey = routeKeyOf(current.cases);
    const baseline =
      stopped || comparing
        ? null
        : mainBaselineOf(
            current.id,
            routeKey,
            await this.store.listRecent(TASK_EVAL_LIMITS.listed),
          );
    const verdict = stopped || comparing ? null : verdictOf(current.cases, baseline);
    const ended = await this.store.put(
      {
        ...current,
        status: stopped ? "stopped" : "finished",
        ...(stopped || comparing ? {} : { routeKey, verdict }),
        ...(comparing ? { comparison: comparisonScores(current) } : {}),
        updatedAt: at,
        endedAt: at,
      },
      current.updatedAt,
    );
    await this.postRunCheck(ended, true);
    // AI-1163: a weekly run that scored worse files its flagged ticket.
    await fileIfRegressed(this.regressionFiler, ended, baseline);
    // At the reserve no PR run waiting on this one starts: each waiting PR gets its skip check.
    await startWaitingPr(this.prRuns(), ended);
    return ended;
  }

  /** AI-884: a platform PR was opened, reopened, marked ready or pushed (`prUpdated`). */
  async pullRequestUpdated(repo: string, pr: EvalPullRequest): Promise<string> {
    if (repo.toLowerCase() !== this.casesRepo.toLowerCase()) return "not the platform repo";
    await this.settleEndedCases();
    return prUpdated(this.prRuns(), pr);
  }

  /** AI-884: what the PR run rules read and write, with this service's own start. */
  private prRuns(): PrRunDeps {
    return {
      store: this.store,
      codeHost: this.codeHost,
      repo: this.casesRepo,
      atQuotaReserve: () => this.atQuotaReserve(),
      stamp: (run) => this.stamp(run),
      now: () => this.now(),
      postCheck: (headSha, check) => this.postCheck(headSha, check),
      link: evalRunsLink(this.appUrl),
      start: (number, headSha, waiting, testsChange) =>
        this.begin("system", { cases: [] }, prTrigger(number), {
          number,
          headSha,
          waiting,
          testsChange,
        }),
    };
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

  /**
   * AI-882: a platform PR merged at head commit `headSha`. Its newest run, if it tested that head
   * (a push after the run leaves it out), counts as main's from `at` once its verdict passed; a
   * run still going is marked now and counts only if it passes (`onMainSince`). Idempotent;
   * one retry on a conflict. True when a run was marked.
   */
  async pullRequestMerged(repo: string, pr: number, headSha: string, at: string) {
    if (repo.toLowerCase() !== this.casesRepo.toLowerCase()) return false;
    for (let attempt = 0; ; attempt++) {
      const recent = await this.store.listRecent(TASK_EVAL_LIMITS.listed);
      const run = recent.find((r) => r.pullRequest === pr);
      if (!run || run.mergedAt !== null || run.harnessSha !== headSha) return false;
      if (run.status !== "running" && run.verdict?.state !== "passed") return false;
      try {
        await this.store.put({ ...run, mergedAt: at, updatedAt: this.stamp(run) }, run.updatedAt);
        return true;
      } catch (err) {
        if (attempt > 0 || !(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
      }
    }
  }

  /** AI-885: a PR run's `task-evals` check on its head; an ended one's reads the author (AI-945). */
  private async postRunCheck(run: TaskEvalRun, ended: boolean): Promise<void> {
    if (run.pullRequest === null || !run.harnessSha) return;
    await this.postCheck(run.harnessSha, await runCheck(this.prRuns(), run, ended));
  }

  /**
   * Posts a check on a platform repo commit. Never throws: a check that can't be posted (no
   * Checks write grant, the host down) is logged, and the eval run carries on.
   */
  private async postCheck(sha: string, check: CommitCheck): Promise<void> {
    if (!this.codeHost) return;
    try {
      await this.codeHost.postCheck(this.casesRepo, sha, check);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "task-evals check not posted",
          component: "task-evals",
          sha,
          error: String(err).slice(0, 300),
        }),
      );
    }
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

/**
 * A finished eval task's numbers and grades on its case (AI-701). It passes when the task
 * finished with no failure, cap or blocker, and every grader that applies passed: the project's
 * checks with the hidden tests copied in (build, fix), and the judge's mark on every criterion
 * (build, refine). A grader that should have run and didn't fails the case, with the reason.
 */
export function resultOf(c: TaskEvalCaseResult, task: Run): TaskEvalCaseResult {
  const cause = task.failure?.cause ?? null;
  const capped = cause === "turn_limit" || cause === "timeout";
  const blocked = task.blockers.length > 0;
  // AI-1154 (ADR-0482): the graders decide, not a reported blocker. Agents report problems the
  // sandbox has at a case's old commit even when the work is right; the blocker is recorded.
  const ran = task.status === "succeeded" && !capped;
  const graded = ran ? gradeOf(task) : { failedCheck: null, met: null, total: null, problem: null };
  const passed = ran && graded.problem === null;
  const blockerNote = blocked ? ` It reported a blocker: ${task.blockers[0]?.detail ?? ""}` : "";
  const reason = passed
    ? null
    : !ran
      ? (task.error ?? `It ended ${task.status}.`)
      : `${graded.problem ?? ""}${blockerNote}`.trim();
  return {
    ...c,
    state: passed ? "passed" : "failed",
    costUsd: task.costUsd,
    turns: task.usage?.turns ?? null,
    seconds: secondsOf(task),
    capped,
    blocked,
    failureCause: cause,
    reason: reason === null ? null : reason.slice(0, TASK_EVAL_LIMITS.reason),
    failedCheck: graded.failedCheck,
    criteriaMet: graded.met,
    criteriaTotal: graded.total,
  };
}

/** AI-701: how far a run may fall from its baseline before it fails (the spike's thresholds). */
const TASK_EVAL_THRESHOLDS = {
  /** Pass rate, in percentage points, below the baseline's. */
  passRateDropPoints: 10,
  /** Cost per completed (passed) case, in percent above the baseline's. */
  costRisePercent: 25,
} as const;

/** The baseline key (AI-701): each case with the model and effort it ran on, by case id. */
export function routeKeyOf(cases: readonly TaskEvalCaseResult[]): string {
  return [...cases]
    .sort((a, b) => a.caseId.localeCompare(b.caseId))
    .map((c) => `${c.caseId}=${c.model ?? "-"}/${c.effort ?? "-"}`)
    .join(",")
    .slice(0, 2000);
}

/**
 * AI-882: when a run counts as main's: a main run (no PR, no branch) from when it ended, or a PR
 * run from when its PR merged at the run's commit and its run passed (AI-1142: or had no baseline
 * to compare with). Null: not a main run (a
 * branch run, AI-883, never is). Runs from
 * before AI-882 have no PR, so they count: the executor only ever ran main's harness.
 */
function onMainSince(r: TaskEvalRun): string | null {
  // AI-1193: a comparison ran chosen configurations, not main's routes.
  if (r.configurations.length > 0) return null;
  // AI-883: a branch run ran a branch's procedures, never main's.
  if (r.branch && r.pullRequest === null) return null;
  // AI-1163: a weekly run sets the score PR runs compare with once at least one case passed.
  if (r.weekly && !anyCasePassed(r)) return null;
  if (r.pullRequest === null) return r.endedAt ?? r.createdAt;
  // AI-884: a PR run that read none of its PR's changes measured main's harness, not the merge.
  if (!r.testsChange) return null;
  // AI-1142 (ADR-0476): a run with no baseline is the first measurement of the harness that
  // merged, so it seeds main's baseline, once at least one case passed.
  const state = r.verdict?.state;
  const seeds = state === "no_baseline" && anyCasePassed(r);
  return state === "passed" || seeds ? r.mergedAt : null;
}

/**
 * AI-1163: main's newest finished run on any routes, by when it became main's: the commit a
 * weekly run compares main's tip with to tell whether anything changed. Null: none.
 */
export function lastMainRunOf(recent: readonly TaskEvalRun[]): TaskEvalRun | null {
  let best: { run: TaskEvalRun; since: string } | null = null;
  for (const r of recent) {
    if (r.status !== "finished") continue;
    const since = onMainSince(r);
    if (since !== null && (!best || since > best.since)) best = { run: r, since };
  }
  return best?.run ?? null;
}

/**
 * AI-882: the baseline for a finished run, main or PR alike: the newest finished main run on the
 * same routes (`routeKey`), newest by when it became main's. Null: no such run (`no_baseline`).
 */
export function mainBaselineOf(
  runId: string,
  routeKey: string,
  recent: readonly TaskEvalRun[],
): TaskEvalRun | null {
  let best: { run: TaskEvalRun; since: string } | null = null;
  for (const r of recent) {
    if (r.id === runId || r.status !== "finished" || r.routeKey !== routeKey) continue;
    const since = onMainSince(r);
    if (since !== null && (!best || since > best.since)) best = { run: r, since };
  }
  return best?.run ?? null;
}

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/**
 * A finished run against its baseline (AI-701): it fails when its pass rate is more than 10
 * points below the baseline's, or its cost per completed case more than 25% above it.
 */
export function verdictOf(
  cases: readonly TaskEvalCaseResult[],
  baseline: TaskEvalRun | null,
): TaskEvalVerdict {
  const passed = cases.filter((c) => c.state === "passed").length;
  const passRate = cases.length > 0 ? round((passed / cases.length) * 100, 1) : 0;
  const cost = cases.reduce((sum, c) => sum + (c.costUsd ?? 0), 0);
  const costPerCompletedUsd = passed > 0 ? round(cost / passed, 4) : null;
  const base = baseline?.verdict ?? null;
  if (!baseline || !base) {
    return {
      state: "no_baseline",
      passRate,
      costPerCompletedUsd,
      baselineRunId: null,
      baselinePassRate: null,
      baselineCostPerCompletedUsd: null,
      reasons: [],
    };
  }
  const reasons: string[] = [];
  const drop = base.passRate - passRate;
  if (drop > TASK_EVAL_THRESHOLDS.passRateDropPoints) {
    reasons.push(
      `Pass rate fell ${round(drop, 1)} points, from ${base.passRate}% to ${passRate}%.`,
    );
  }
  const before = base.costPerCompletedUsd;
  if (before !== null && before > 0 && costPerCompletedUsd !== null) {
    const rise = ((costPerCompletedUsd - before) / before) * 100;
    if (rise > TASK_EVAL_THRESHOLDS.costRisePercent) {
      reasons.push(
        `Cost per completed case rose ${round(rise, 0)}%, from $${before} to $${costPerCompletedUsd}.`,
      );
    }
  }
  return {
    state: reasons.length > 0 ? "failed" : "passed",
    passRate,
    costPerCompletedUsd,
    baselineRunId: baseline.id,
    baselinePassRate: base.passRate,
    baselineCostPerCompletedUsd: before,
    reasons,
  };
}
