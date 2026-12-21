import {
  TASK_EVAL_LIMITS,
  WorkTrackerError,
  type CodeHost,
  type PullRequest,
  type TaskEvalRun,
  type TaskEvalStore,
} from "@andy/contracts";
import { DomainError } from "./errors";
import { changesHarness, prEvalRefusal } from "./task-eval-runs";
import type { CaseReader } from "./task-evals";

/**
 * AI-884 (ADR-0401): a platform PR that changes a harness path (`HARNESS_PATHS`) gets a task eval
 * run of every case on its head commit, started by the system. One run is in flight at a time:
 * during another run, or this PR's own run on an older head, the PR waits on that run
 * (`waitingPullRequests`) and starts on its newest head when it ends. At the 80% quota reserve
 * nothing starts.
 */

/** What a run started by a platform PR also reads: the PR and its changed files. */
export type EvalCodeHost = CaseReader & Pick<CodeHost, "getPullRequest" | "listChangedFiles">;

/** A platform PR as the webhook delivers it. */
export type EvalPullRequest = Pick<
  PullRequest,
  "number" | "state" | "draft" | "fromFork" | "intoDefaultBranch" | "headSha"
>;

/** What the PR run rules read and write; `start` is `TaskEvalService`'s own start of a PR run. */
export interface PrRunDeps {
  store: TaskEvalStore;
  codeHost: EvalCodeHost | null;
  /** The platform repo. */
  repo: string;
  atQuotaReserve: () => Promise<boolean>;
  stamp: (run: TaskEvalRun) => string;
  start: (pr: number, headSha: string, waiting: number[]) => Promise<TaskEvalRun>;
}

const SHA = /^[0-9a-f]{40}$/;

/** A PR run's trigger, as the panel shows it. */
export const prTrigger = (pr: number) => `Platform PR #${pr} changed agent tool or procedure files`;

/** Whether one of the recent runs already tested this PR head. */
const headHasRun = (recent: readonly TaskEvalRun[], pr: number, headSha: string) =>
  recent.some((r) => r.pullRequest === pr && r.harnessSha === headSha);

/** Why this PR gets no run, before any run is read; null when it may. */
async function prRefusal(deps: PrRunDeps, pr: EvalPullRequest): Promise<string | null> {
  const refusal = prEvalRefusal(pr);
  if (refusal) return refusal;
  if (!SHA.test(pr.headSha)) return "the PR's head isn't a commit id";
  if (!deps.codeHost) return "the code host isn't connected";
  const files = await deps.codeHost.listChangedFiles(deps.repo, pr.number);
  return changesHarness(files) ? null : "no agent tool or procedure file changed";
}

/**
 * A platform PR was opened, reopened, marked ready or pushed (the caller checked the repo): starts
 * its run, or makes it wait on the run in flight. Returns what happened, for the log; never throws
 * for a refusal. One retry when the runs change under it.
 */
export async function prUpdated(deps: PrRunDeps, pr: EvalPullRequest): Promise<string> {
  const refusal = await prRefusal(deps, pr);
  if (refusal) return `no run: ${refusal}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const recent = await deps.store.listRecent(TASK_EVAL_LIMITS.listed);
    if (headHasRun(recent, pr.number, pr.headSha)) return "no run: this head already has one";
    const running = recent.find((r) => r.status === "running");
    const outcome = running ? await waitOn(deps, running, pr.number) : await startNow(deps, pr);
    if (outcome) return outcome;
  }
  return "no run: the eval runs kept changing; the next push tries again";
}

/** Starts the PR's run; null when another run started first (the caller waits on it). */
async function startNow(deps: PrRunDeps, pr: EvalPullRequest): Promise<string | null> {
  if (await deps.atQuotaReserve()) return "no run: the subscription is at its 80% quota reserve";
  try {
    const run = await deps.start(pr.number, pr.headSha, []);
    return `started ${run.id} (${run.status})`;
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    return err.code === "run_limit" ? null : `no run: ${err.message}`;
  }
}

/** Adds the PR to the running run's waiting list; null on a write conflict (the caller retries). */
async function waitOn(deps: PrRunDeps, running: TaskEvalRun, pr: number): Promise<string | null> {
  const waiting = running.waitingPullRequests;
  if (waiting.includes(pr)) return `waiting on ${running.id}`;
  if (waiting.length >= TASK_EVAL_LIMITS.waitingPullRequests) {
    return `no run: ${TASK_EVAL_LIMITS.waitingPullRequests} PRs already wait on ${running.id}`;
  }
  try {
    await deps.store.put(
      { ...running, waitingPullRequests: [...waiting, pr], updatedAt: deps.stamp(running) },
      running.updatedAt,
    );
    return `waiting on ${running.id}`;
  } catch (err) {
    if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
    return null;
  }
}

/**
 * A run ended: the first PR waiting on it that still qualifies, read again from the code host,
 * starts a run on its newest head, and the rest wait on that run. Nothing at the quota reserve.
 * Never throws: the run has already ended.
 */
export async function startWaitingPr(deps: PrRunDeps, ended: TaskEvalRun): Promise<void> {
  const waiting = [...ended.waitingPullRequests];
  const codeHost = deps.codeHost;
  if (waiting.length === 0 || !codeHost) return;
  try {
    if (await deps.atQuotaReserve()) return;
    const recent = await deps.store.listRecent(TASK_EVAL_LIMITS.listed);
    for (let number = waiting.shift(); number !== undefined; number = waiting.shift()) {
      const pr = await codeHost.getPullRequest(deps.repo, number);
      if (!pr || headHasRun(recent, number, pr.headSha) || (await prRefusal(deps, pr))) continue;
      await deps.start(number, pr.headSha, waiting);
      return;
    }
  } catch (err) {
    console.log(
      JSON.stringify({
        severity: "WARNING",
        message: "a waiting PR's eval run didn't start",
        component: "task-evals",
        evalRunId: ended.id,
        error: String(err).slice(0, 300),
      }),
    );
  }
}
