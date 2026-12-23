import {
  TASK_EVAL_LIMITS,
  TaskEvalCandidate,
  TaskEvalRepoPath,
  type CodeHost,
  type Project,
  type PullRequest,
  type Run,
  type RunStore,
  type TaskEvalStore,
  type WorkTracker,
} from "@andy/contracts";

/**
 * Eval cases from fixed failures (AI-944, ADR-0456). When a PR linked to a ticket merges into its
 * repo's default branch, and that ticket had a failed build or a fix task, the platform records a
 * candidate case: the PR's base commit, the merge commit (known good) and the test files the PR
 * added or changed (the hidden tests). One per ticket.
 *
 * Its replay check reads each hidden test at the base commit: a case whose tests are all already
 * there, unchanged, can't show the failure at the base commit, so it is dropped with that reason;
 * so is one with no tests. A kept candidate is accepted by Autopilot (when on for the project) and
 * joins the project's active set, at most `activeCasesPerProject`: the oldest active case retires.
 * Never throws: the merge already happened, and a missed case is only a smaller eval set.
 */

/** Test files by the usual conventions (JS/TS, Go, Python, and test directories). */
const TEST_PATH =
  /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[cm]?[jt]sx?$|_test\.go$|(^|\/)test_[^/]+\.py$|_test\.py$/;

export const DROP_NO_TESTS =
  "The merged PR changed no test file, so no test can show the failure at its base commit.";
export const DROP_SAME_TESTS =
  "Every test the merged PR changed is the same at its base commit, so the replay can't show the failure there.";
export const CHECK_UNREAD =
  "The replay check couldn't read the repo's full change, so this candidate waits; the project's next merged ticket checks it again.";

/** Waiting candidates one merge re-checks: a cap on reads before fan-out (ADR-0191). */
export const RETRY_PER_MERGE = 3;

/** The merged PR, as the webhook saw it. */
export type MergedTicketPr = Pick<
  PullRequest,
  "number" | "fromFork" | "baseSha" | "mergeSha" | "state" | "intoDefaultBranch"
>;

export type CandidateCodeHost = Pick<CodeHost, "listChangedFiles" | "readFile">;

function log(severity: "INFO" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "task-eval-candidates", ...fields }));
}

/** What failed on the ticket before its fix merged; null: nothing did. Eval tasks don't count. */
export function failureOf(runs: readonly Run[]): TaskEvalCandidate["failure"] | null {
  const own = runs.filter((r) => r.evalCase === null);
  if (own.some((r) => r.step === "build" && r.status === "failed")) return "build_failed";
  if (own.some((r) => r.step === "fix")) return "fix_task";
  return null;
}

/** The PR's test files that can be copied in, capped. */
export function hiddenTestsOf(paths: readonly string[]): string[] {
  return paths
    .filter((p) => TEST_PATH.test(p) && TaskEvalRepoPath.safeParse(p).success)
    .slice(0, TASK_EVAL_LIMITS.hiddenTests);
}

export class TaskEvalCandidates {
  constructor(
    private readonly store: Pick<
      TaskEvalStore,
      "getCandidate" | "putCandidate" | "listWaitingCandidates" | "listActiveCandidates"
    >,
    private readonly runs: Pick<RunStore, "listForTicket">,
    private readonly tracker: Pick<WorkTracker, "getTicketByKey">,
    private readonly codeHost: CandidateCodeHost,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * A PR linked to `ticketKey` merged into `repo`'s default branch. Records a case when it
   * should: never for a fork's PR, an unmerged one, or one with no base or merge commit.
   */
  async ticketMerged(
    project: Project,
    repo: string,
    pr: MergedTicketPr,
    ticketKey: string | null | undefined,
  ): Promise<void> {
    if (!ticketKey || pr.fromFork || pr.state !== "merged" || !pr.intoDefaultBranch) return;
    if (!pr.baseSha || !pr.mergeSha) return;
    const merged = { repo, number: pr.number, baseSha: pr.baseSha, mergeSha: pr.mergeSha };
    try {
      const recorded = await this.record(project, merged, ticketKey);
      if (recorded) {
        log("INFO", "eval case recorded", {
          projectId: project.id,
          ticket: ticketKey,
          state: recorded.state,
        });
      }
    } catch (err) {
      log("ERROR", "eval case not recorded", {
        projectId: project.id,
        ticket: ticketKey,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    await this.retryWaiting(project, `${project.id}_${ticketKey}`);
  }

  private async record(
    project: Project,
    pr: { repo: string; number: number; baseSha: string; mergeSha: string },
    ticketKey: string,
  ): Promise<TaskEvalCandidate | null> {
    const id = `${project.id}_${ticketKey}`;
    // A waiting candidate is checked again on a redelivered merge; a settled case never is.
    const prior = await this.store.getCandidate(id);
    if (prior && prior.state !== "candidate") return null;
    const ticket = await this.tracker.getTicketByKey(project.id, ticketKey);
    if (!ticket) return null;
    const failure = failureOf(await this.runs.listForTicket(project.id, ticket.id));
    if (!failure) return null;

    const at = this.now().toISOString();
    const base: TaskEvalCandidate = {
      id,
      projectId: project.id,
      project: project.key,
      ticketKey,
      ticketTitle: ticket.title.slice(0, TASK_EVAL_LIMITS.title),
      source: "fixed_failure",
      step: "build",
      runId: null,
      failure,
      repo: pr.repo,
      pullRequest: pr.number,
      baseSha: pr.baseSha,
      knownGoodSha: pr.mergeSha,
      hiddenTests: [],
      state: "candidate",
      stateReason: null,
      acceptedBy: null,
      createdAt: prior?.createdAt ?? at,
      updatedAt: at,
    };
    return this.settle(project, await this.replayCheck(base));
  }

  /** Stores a checked case; Autopilot accepts a kept one when on. */
  private async settle(project: Project, checked: TaskEvalCandidate): Promise<TaskEvalCandidate> {
    const candidate = TaskEvalCandidate.parse(checked);
    if (candidate.state === "candidate" && !candidate.stateReason && project.autopilot) {
      return this.accept(candidate);
    }
    return this.store.putCandidate(candidate);
  }

  /**
   * Each linked merge in the project also re-checks a few of its waiting candidates (at most
   * `RETRY_PER_MERGE`, least recently checked first, so a case that never becomes readable moves
   * to the back instead of blocking the rest): one whose repo couldn't be read is read again, and
   * Autopilot, turned on since, accepts a kept one. Unread and kept ones are read separately, so
   * kept ones piling up while Autopilot is off never fill the unread ones' read cap. Never throws.
   */
  private async retryWaiting(project: Project, skipId: string): Promise<void> {
    try {
      const unread = await this.store.listWaitingCandidates(project.id, CHECK_UNREAD);
      const kept = project.autopilot
        ? await this.store.listWaitingCandidates(project.id, null)
        : [];
      const waiting = [...unread, ...kept]
        .filter((c) => c.id !== skipId)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
        .slice(0, RETRY_PER_MERGE);
      for (const c of waiting) {
        const at = this.now().toISOString();
        const checked = c.stateReason
          ? await this.replayCheck({ ...c, hiddenTests: [], stateReason: null, updatedAt: at })
          : { ...c, updatedAt: at };
        const settled = await this.settle(project, checked);
        log("INFO", "eval case re-checked", {
          projectId: project.id,
          ticket: c.ticketKey,
          state: settled.state,
        });
      }
    } catch (err) {
      log("ERROR", "eval case re-check failed", {
        projectId: project.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Reads the PR's test files at the known-good commit and at the base commit. Keeps the ones
   * still there after the merge; drops the case when none is left, or when every one is the same
   * at the base commit.
   */
  private async replayCheck(c: TaskEvalCandidate): Promise<TaskEvalCandidate> {
    // Only fixed failures are checked, and they always have both (AI-1195 cases have neither).
    const { pullRequest, knownGoodSha } = c;
    if (pullRequest === null || knownGoodSha === null) return { ...c, stateReason: CHECK_UNREAD };
    try {
      const listing = await this.codeHost.listChangedFiles(c.repo, pullRequest);
      // A cut-short listing may miss test files: wait rather than drop or keep part of them.
      if (!listing.complete) return { ...c, stateReason: CHECK_UNREAD };
      const tests: string[] = [];
      let changed = false;
      for (const path of hiddenTestsOf(listing.items.map((f) => f.path))) {
        const after = await this.codeHost.readFile(c.repo, path, knownGoodSha);
        if (after === null) continue; // the PR deleted it
        tests.push(path);
        const before = await this.codeHost.readFile(c.repo, path, c.baseSha);
        if (before !== after) changed = true;
      }
      if (tests.length === 0) return { ...c, state: "dropped", stateReason: DROP_NO_TESTS };
      if (!changed) {
        return { ...c, hiddenTests: tests, state: "dropped", stateReason: DROP_SAME_TESTS };
      }
      return { ...c, hiddenTests: tests };
    } catch {
      return { ...c, stateReason: CHECK_UNREAD };
    }
  }

  /** Autopilot accepts the case; the project's oldest active cases beyond the cap retire. */
  private async accept(c: TaskEvalCandidate): Promise<TaskEvalCandidate> {
    return (await activateCase(this.store, c, "autopilot", this.now)).accepted;
  }
}

/**
 * Stores the case as active, accepted by `acceptedBy`, then retires the project's oldest active
 * cases beyond `activeCasesPerProject`, each saying which case replaced it. Returns the case and
 * the ones it retired, oldest first. Shared by Autopilot's acceptance (AI-944) and Andy's add
 * from a past task (AI-1195).
 */
export async function activateCase(
  store: Pick<TaskEvalStore, "putCandidate" | "listActiveCandidates">,
  c: TaskEvalCandidate,
  acceptedBy: string,
  now: () => Date,
): Promise<{ accepted: TaskEvalCandidate; retired: TaskEvalCandidate[] }> {
  const accepted = await store.putCandidate({ ...c, state: "active", acceptedBy });
  const active = await store.listActiveCandidates(c.projectId);
  const over = active.length - TASK_EVAL_LIMITS.activeCasesPerProject;
  const at = now().toISOString();
  const retired: TaskEvalCandidate[] = [];
  for (const old of active.filter((a) => a.id !== accepted.id).slice(0, Math.max(0, over))) {
    retired.push(
      await store.putCandidate({
        ...old,
        state: "retired",
        stateReason: `Retired for a newer case, ${accepted.ticketKey}: a project keeps at most ${TASK_EVAL_LIMITS.activeCasesPerProject}.`,
        updatedAt: at,
      }),
    );
  }
  return { accepted, retired };
}
