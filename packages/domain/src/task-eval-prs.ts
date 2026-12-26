import {
  TASK_EVAL_LIMITS,
  type CommitCheck,
  WorkTrackerError,
  type CodeHost,
  type PullRequest,
  type TaskEvalRun,
  type TaskEvalStore,
} from "@andy/contracts";
import { DomainError } from "./errors";
import {
  TASK_EVALS_CHECK,
  endedCheck,
  isAgentPr,
  notHarnessCheck,
  runningCheck,
  skippedCheck,
  waitingCheck,
} from "./task-eval-checks";
import { changeReadFromHead, prEvalRefusal, proceduresReadFromHead } from "./task-eval-runs";
import { holding } from "./task-eval-report-only";
import { isImproveBranch } from "./improve-prs";
import type { CaseReader } from "./task-eval-case-files";

/**
 * AI-884 (ADR-0401): a platform PR that changes a file the run reads from its head (a replayed
 * step's procedure or result schema, `changeReadFromHead`; AI-1154, ADR-0482) gets a task eval
 * run of every case on its head commit, started by the system. One run is in flight at a time:
 * during another run, or this PR's own run on an older head, the PR waits on that run
 * (`waitingPullRequests`) and starts on its newest head when it ends. A start that loses to
 * another run hands its PRs to that run. At the 80% quota reserve, or once a PR started
 * `prRunsPerDay` runs in 24 hours, nothing starts.
 *
 * AI-945 (ADR-0470): every outcome for a PR that changes a harness path shows on its `task-evals`
 * check, so the check can be required: waiting is in progress, and a skip (the reserve, the
 * daily cap, a full waiting list) is neutral on a person's PR and a failure on an agent's.
 */

/** What a run started by a platform PR also reads: the PR and its changed files. */
export type EvalCodeHost = CaseReader &
  Pick<
    CodeHost,
    "getPullRequest" | "listChangedFiles" | "listHeadChecks" | "postCheck" | "listCommitsBetween"
  >;

/** A platform PR as the webhook delivers it. */
export type EvalPullRequest = Pick<
  PullRequest,
  "number" | "state" | "draft" | "fromFork" | "intoDefaultBranch" | "headSha" | "headRef"
>;

/** What the PR run rules read and write; `start` is `TaskEvalService`'s own start of a PR run. */
export interface PrRunDeps {
  store: TaskEvalStore;
  codeHost: EvalCodeHost | null;
  /** The platform repo. */
  repo: string;
  atQuotaReserve: () => Promise<boolean>;
  stamp: (run: TaskEvalRun) => string;
  now: () => Date;
  /** AI-885: posts the `task-evals` check on a PR head; never throws. */
  postCheck: (headSha: string, check: CommitCheck) => Promise<void>;
  /** AI-945: the runs page the check links to; null without one. */
  link: string | null;
  /**
   * `testsChange`: whether the run reads any of the PR's changed files from its head. AI-1136:
   * `procedures`, the procedures the PR changed: the run takes only the cases that read them
   * (null: every case).
   */
  start: (
    pr: number,
    headSha: string,
    waiting: number[],
    testsChange: boolean,
    procedures: ReadonlySet<string> | null,
  ) => Promise<TaskEvalRun>;
}

const SHA = /^[0-9a-f]{40}$/;

/** AI-884: a run's PR fields: its PR, the PRs waiting on it, and whether it reads the change. */
export function prFieldsOf(
  pr: { number: number; waiting: number[]; testsChange: boolean } | null,
): Pick<TaskEvalRun, "pullRequest" | "waitingPullRequests" | "testsChange"> {
  return pr
    ? { pullRequest: pr.number, waitingPullRequests: pr.waiting, testsChange: pr.testsChange }
    : { pullRequest: null, waitingPullRequests: [], testsChange: true };
}

/** A PR run's `task-evals` check: running, or ended (AI-945: a skip's conclusion is by author). */
export async function runCheck(
  deps: Pick<PrRunDeps, "codeHost" | "repo" | "link">,
  run: TaskEvalRun,
  ended: boolean,
): Promise<CommitCheck> {
  if (run.pullRequest === null) return runningCheck(run, deps.link);
  // AI-1120: read even while the run goes, so an Improve PR's in-progress check holds it.
  const headRef = await headRefOf(deps.codeHost, deps.repo, run.pullRequest);
  // AI-945: a PR that can't be read counts as an agent's, so a skip fails rather than passes.
  const check = ended
    ? endedCheck(run, deps.link, headRef === null || isAgentPr(headRef))
    : runningCheck(run, deps.link);
  return forPr(headRef, check);
}

/**
 * AI-1120: the check as an Improve PR gets it: holding (`holding`), so it stays pending while
 * its run goes and fails when the score drops, even while evals only report on other PRs. Only a
 * PR known to be an Improve PR is held: one that can't be read (`null`) keeps the report-only
 * rule (ADR-0480), so a GitHub outage never holds a person's PR.
 */
export const forPr = (headRef: string | null, check: CommitCheck): CommitCheck =>
  headRef !== null && isImproveBranch(headRef) ? holding(check) : check;

/** The PR's head branch; null when the PR can't be read. */
async function headRefOf(
  codeHost: EvalCodeHost | null,
  repo: string,
  pr: number,
): Promise<string | null> {
  try {
    return (await codeHost?.getPullRequest(repo, pr))?.headRef ?? null;
  } catch {
    return null;
  }
}

/** A PR run's trigger, as the panel shows it. */
export const prTrigger = (pr: number) => `Platform PR #${pr} changed agent tool or procedure files`;

/** A run that stopped before any case started (it lost a start race, or met the reserve). */
const neverStarted = (r: TaskEvalRun) =>
  r.status === "stopped" && r.cases.every((c) => c.runId === null);

/** Whether one of the recent runs already tested this PR head. */
const headHasRun = (recent: readonly TaskEvalRun[], pr: number, headSha: string) =>
  recent.some((r) => r.pullRequest === pr && r.harnessSha === headSha && !neverStarted(r));

const DAY_MS = 24 * 60 * 60 * 1000;

/** Why this PR may start no more runs today (ADR-0191 cap); null when it may. */
function overDailyCap(deps: PrRunDeps, recent: readonly TaskEvalRun[], pr: number): string | null {
  const since = deps.now().getTime() - DAY_MS;
  const started = recent.filter(
    (r) => r.pullRequest === pr && !neverStarted(r) && Date.parse(r.createdAt) > since,
  ).length;
  return started >= TASK_EVAL_LIMITS.prRunsPerDay
    ? `this PR already started ${TASK_EVAL_LIMITS.prRunsPerDay} runs in 24 hours`
    : null;
}

/** Whether the head already shows a passed `task-evals` check; false when it can't be read. */
async function passedOnHead(codeHost: EvalCodeHost, repo: string, sha: string): Promise<boolean> {
  try {
    const { items } = await codeHost.listHeadChecks(repo, sha, [TASK_EVALS_CHECK]);
    return items.some((c) => c.status === "completed" && c.conclusion === "success");
  } catch {
    return false;
  }
}

/** Why this PR gets no run, before any run is read, or whether its run would test the change. */
async function prRefusal(
  deps: PrRunDeps,
  pr: EvalPullRequest,
): Promise<{ refusal: string } | Reads> {
  const refusal = prEvalRefusal(pr);
  if (refusal) return { refusal };
  if (!SHA.test(pr.headSha)) return { refusal: "the PR's head isn't a commit id" };
  if (!deps.codeHost) return { refusal: "the code host isn't connected" };
  const files = await deps.codeHost.listChangedFiles(deps.repo, pr.number);
  // AI-1154 (ADR-0482): a run reads only the replayed steps' procedures and schemas (and, since
  // AI-1135, agent rules) from the head, so a PR changing none of them would measure main's; a
  // listing cut short still runs.
  if (files.complete && !changeReadFromHead(files)) {
    // AI-885: the check passes, so it can be required on every PR. Posted once per head: each
    // post adds a check run, and a reopen or a redelivered webhook would pile them up.
    if (!(await passedOnHead(deps.codeHost, deps.repo, pr.headSha))) {
      await deps.postCheck(pr.headSha, notHarnessCheck());
    }
    return { refusal: "no file an eval run reads from the PR changed" };
  }
  return { testsChange: changeReadFromHead(files), procedures: proceduresReadFromHead(files) };
}

/** What a PR's run reads from its head: whether any changed file, and which procedures. */
interface Reads {
  testsChange: boolean;
  procedures: ReadonlySet<string> | null;
}

/**
 * A platform PR was opened, reopened, marked ready or pushed (the caller checked the repo): starts
 * its run, or makes it wait on the run in flight. Returns what happened, for the log; never throws
 * for a refusal. One retry when the runs change under it.
 */
export async function prUpdated(deps: PrRunDeps, pr: EvalPullRequest): Promise<string> {
  const checked = await prRefusal(deps, pr);
  if ("refusal" in checked) return `no run: ${checked.refusal}`;
  const skip = async (why: string) => {
    const check = skippedCheck(why, isAgentPr(pr.headRef), deps.link);
    await deps.postCheck(pr.headSha, forPr(pr.headRef, check));
    return `no run: ${why}`;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const recent = await deps.store.listRecent(TASK_EVAL_LIMITS.listed);
    if (headHasRun(recent, pr.number, pr.headSha)) return "no run: this head already has one";
    const capped = overDailyCap(deps, recent, pr.number);
    if (capped) return skip(capped);
    const running = recent.find((r) => r.status === "running");
    if (running) {
      const waited = await waitOn(deps, running, [pr.number]);
      if (!waited) continue;
      if (waited.dropped.length > 0) return skip(waited.outcome.slice("no run: ".length));
      await deps.postCheck(pr.headSha, forPr(pr.headRef, waitingCheck(running.id, deps.link)));
      return waited.outcome;
    }
    const outcome = await startNow(deps, pr, checked);
    if (outcome === RESERVE) return skip(RESERVE);
    if (outcome) return outcome;
  }
  return "no run: the eval runs kept changing; the next push tries again";
}

const RESERVE = "the subscription is at its 80% quota reserve";

/** Starts the PR's run; null when another run started first (the caller waits on it). */
async function startNow(
  deps: PrRunDeps,
  pr: EvalPullRequest,
  reads: Reads,
): Promise<string | null> {
  if (await deps.atQuotaReserve()) return RESERVE;
  try {
    const run = await deps.start(pr.number, pr.headSha, [], reads.testsChange, reads.procedures);
    if (neverStarted(run) && !(await deps.atQuotaReserve())) return null; // lost a start race
    return `started ${run.id} (${run.status})`;
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
    return err.code === "run_limit" ? null : `no run: ${err.message}`;
  }
}

/**
 * Adds the PRs to the running run's waiting list, in order, as far as its cap allows; `dropped`
 * lists the PRs that didn't fit. Null on a write conflict (the caller retries).
 */
async function waitOn(
  deps: PrRunDeps,
  running: TaskEvalRun,
  prs: readonly number[],
): Promise<{ outcome: string; dropped: number[] } | null> {
  const waiting = [...running.waitingPullRequests];
  for (const pr of prs) {
    if (!waiting.includes(pr) && waiting.length < TASK_EVAL_LIMITS.waitingPullRequests) {
      waiting.push(pr);
    }
  }
  const dropped = prs.filter((pr) => !waiting.includes(pr));
  if (dropped.length === prs.length) {
    const outcome = `no run: ${TASK_EVAL_LIMITS.waitingPullRequests} PRs already wait on ${running.id}`;
    return { outcome, dropped };
  }
  const outcome = `waiting on ${running.id}`;
  if (waiting.length === running.waitingPullRequests.length) return { outcome, dropped };
  try {
    await deps.store.put(
      { ...running, waitingPullRequests: waiting, updatedAt: deps.stamp(running) },
      running.updatedAt,
    );
    return { outcome, dropped };
  } catch (err) {
    if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
    return null;
  }
}

/**
 * A run ended: the first PR waiting on it that still qualifies, read again from the code host,
 * starts a run on its newest head, and the rest wait on that run. When another run started first,
 * all of them wait on that one instead. Nothing at the quota reserve. Never throws: the run has
 * already ended.
 */
export async function startWaitingPr(deps: PrRunDeps, ended: TaskEvalRun): Promise<void> {
  const waiting = [...ended.waitingPullRequests];
  const codeHost = deps.codeHost;
  if (waiting.length === 0 || !codeHost) return;
  // AI-945: the PRs whose "Waiting" check is still open; any exit that starts none of them
  // completes it with the reason, so a required check never stays pending.
  let carried = [...waiting];
  try {
    if (await deps.atQuotaReserve()) return await skipAll(deps, codeHost, carried, RESERVE);
    const recent = await deps.store.listRecent(TASK_EVAL_LIMITS.listed);
    for (let number = waiting.shift(); number !== undefined; number = waiting.shift()) {
      carried = [number, ...waiting];
      const pr = await codeHost.getPullRequest(deps.repo, number);
      if (!pr || headHasRun(recent, number, pr.headSha)) continue;
      const capped = overDailyCap(deps, recent, number);
      if (capped) {
        await skipOne(deps, pr, capped);
        continue;
      }
      const checked = await prRefusal(deps, pr);
      if ("refusal" in checked) continue;
      await startOrHandOff(deps, { codeHost, ended }, pr, waiting, checked);
      return;
    }
  } catch (err) {
    warn(ended, err);
    await skipAll(deps, codeHost, carried, NOT_STARTED).catch((e: unknown) => warn(ended, e));
  }
}

/**
 * Starts the first waiting PR's run, carrying the rest; when another run started first, hands
 * them all to it. AI-945: a PR left without a run gets its skip check.
 */
async function startOrHandOff(
  deps: PrRunDeps,
  { codeHost, ended }: { codeHost: EvalCodeHost; ended: TaskEvalRun },
  pr: EvalPullRequest,
  waiting: number[],
  reads: Reads,
): Promise<void> {
  const carried = [pr.number, ...waiting];
  try {
    const run = await deps.start(
      pr.number,
      pr.headSha,
      waiting,
      reads.testsChange,
      reads.procedures,
    );
    if (!neverStarted(run)) return;
    if (await deps.atQuotaReserve()) return await skipAll(deps, codeHost, carried, RESERVE);
  } catch (err) {
    if (!(err instanceof DomainError && err.code === "run_limit")) throw err;
  }
  const dropped = await handOff(deps, carried);
  if (dropped.length === 0) return;
  warn(
    ended,
    new Error(`no room on the run in flight for PR ${dropped.map((n) => `#${n}`).join(", ")}`),
  );
  await skipAll(deps, codeHost, dropped, "the run in flight has no room for it to wait");
}

const NOT_STARTED = "its eval run couldn't start after the run it waited on ended";

/** AI-945: a waiting PR that gets no run shows why on its head, if it still changes the harness. */
async function skipOne(deps: PrRunDeps, pr: EvalPullRequest, why: string): Promise<void> {
  if (prEvalRefusal(pr) || !SHA.test(pr.headSha)) return;
  const check = skippedCheck(why, isAgentPr(pr.headRef), deps.link);
  await deps.postCheck(pr.headSha, forPr(pr.headRef, check));
}

/** AI-945: the run ended at the reserve, so none of the PRs waiting on it starts (at most 5). */
async function skipAll(
  deps: PrRunDeps,
  codeHost: EvalCodeHost,
  prs: readonly number[],
  why: string,
): Promise<void> {
  for (const number of prs) {
    const pr = await codeHost.getPullRequest(deps.repo, number);
    if (pr) await skipOne(deps, pr, why);
  }
}

/**
 * Another run started first: the PRs wait on it instead. One retry on a write conflict. Returns
 * the PRs that didn't fit on its waiting list; throws when the PRs can't wait at all.
 */
async function handOff(deps: PrRunDeps, prs: readonly number[]): Promise<number[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const running = (await deps.store.listRecent(TASK_EVAL_LIMITS.listed)).find(
      (r) => r.status === "running",
    );
    if (!running) throw new Error("the run that started first ended before the PRs could wait");
    const waited = await waitOn(deps, running, prs);
    if (!waited) continue;
    return waited.dropped;
  }
  throw new Error("the runs kept changing; the PRs' next push tries again");
}

/** Logs a waiting PR's start that failed; the PR's next push tries again. */
function warn(ended: TaskEvalRun, err: unknown) {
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
