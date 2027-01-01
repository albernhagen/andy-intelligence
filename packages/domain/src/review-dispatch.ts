import {
  REVIEW_DISPATCHES_MAX,
  type CodeHost,
  type ChangedFile,
  type CommitCheck,
  type Listing,
  type Project,
  type PullRequest,
  type PullReviews,
  type ReportedFindings,
  type ReviewDispatch,
  type ReviewDispatchLedger,
  type ReviewDispatchReport,
  type ReviewDispatchState,
  type ReviewDispatchVerdict,
  type ReviewDispatchView,
  type ReviewerRole,
} from "@andy/contracts";
import {
  REVIEWERS,
  reviewFinished,
  reviewMainComment,
  reviewRunning,
  reviewStopped,
} from "./review-dispatch-checks";
import { changesReviewFile, markPull, pullFromMain, samePull } from "./review-pull-marks";
import { REVIEW_DISPATCH_WORKFLOW } from "./run-gate";
import { prEvalRefusal } from "./task-eval-runs";

/**
 * AI-1433 (ADR-0715): both PR reviews, started by the control plane from the default branch's own
 * workflow, so a PR that changes the review code is still reviewed, by code it can't change.
 *
 * The ledger's record says which commit a run reviews. A run is told its commit only from there,
 * and its result counts only while the record is open, so a late result for an older commit or a
 * run nobody here started changes nothing. The newest review of each PR is kept here too and never
 * read from a comment: the App's comment with it (AI-1518) is a copy for people.
 */

/** Starts per PR per hour, retries included (ADR-0191: automatic spend). */
export const REVIEW_STARTS_PER_PULL_HOUR = 6;
/** Starts per project per UTC day, retries included. */
export const REVIEW_STARTS_PER_DAY = 60;
/** Starts per commit: the first, then again after a lost run. */
export const REVIEW_ATTEMPTS_PER_COMMIT = 3;
/** No result after this long: the run is lost. Its jobs' own time limits add up to 35 minutes. */
export const REVIEW_LOST_AFTER_MS = 45 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** How long the sweep keeps a review whose PR can't be read, before it gives up. */
const REVIEW_RETRY_FOR_MS = 24 * HOUR_MS;
const OVER_A_CAP = "skipped: over a cap";

/** One reviewer's findings on a commit, to record beside the ordinary reviews' (AI-1518). */
export interface MainReviewFindings {
  projectId: string;
  repo: string;
  pullNumber: number;
  reviewer: ReviewerRole;
  headSha: string;
  findings: ReportedFindings;
}

/** A PR's head; `files` when the caller has read them, which saves a read. */
export interface ReviewedHead {
  projectId: string;
  repo: string;
  pr: Pick<PullRequest, "number" | "headSha">;
  files?: Listing<ChangedFile> | undefined;
}

/** What the control plane keeps of a commit's reviews from the default branch. */
export interface MainReviews {
  /** `open`: still running. `none`: this commit has no review, or its start was refused or lost. */
  status: "open" | "done" | "none";
  endedAt: string | null;
  /** Empty unless `done`. `text` is null for a review that wasn't completed. */
  results: { role: ReviewerRole; verdict: ReviewDispatchVerdict; text: string | null }[];
}

export interface ReviewDispatchDeps {
  ledger: ReviewDispatchLedger;
  codeHost: Pick<
    CodeHost,
    | "getPullRequest"
    | "listChangedFiles"
    | "dispatchWorkflow"
    | "postCheck"
    | "putAppComment"
    | "cancelWorkflowRun"
  >;
  /** The one repo whose PRs are reviewed from the default branch; absent: any (tests). */
  repo?: string | undefined;
  /** AI-1518: writes a completed review's findings where the ordinary reviews' go. */
  recordFindings?: ((review: MainReviewFindings) => Promise<unknown>) | undefined;
  now?: (() => Date) | undefined;
}

/** A repo's PRs reviewed from the default branch, as far back as the records go. */
export interface PullsReviewed {
  pulls: ReadonlySet<number>;
  completed: boolean;
}

type Decision =
  | { kind: "known" }
  | { kind: "capped"; why: string; ended: ReviewDispatch[] }
  | { kind: "start"; next: ReviewDispatch; ended: ReviewDispatch[] };

type Update = { state: ReviewDispatchState; result: Decision };

/** The reviewer read the commit and gave an answer. */
const completed = (verdict: ReviewDispatchVerdict) => verdict === "passed" || verdict === "failed";
const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const pullKey = (d: Pick<ReviewDispatch, "repo" | "pullNumber">) =>
  `${d.repo.toLowerCase()}#${d.pullNumber}`;

/** Why a PR gets no review from the default branch; null when it may. */
export function reviewRefusal(pr: PullRequest): string | null {
  // As the required reviews: Dependabot's PRs are covered by dependency review and CodeQL.
  if (pr.headRef.startsWith("dependabot/")) return "the PR is Dependabot's";
  return prEvalRefusal(pr);
}

/** The cap a new start of this PR's reviews would pass, or null. */
function capReached(all: ReviewDispatch[], pull: string, now: Date): string | null {
  const at = now.getTime();
  const hour = all.filter(
    (d) => pullKey(d) === pull && at - Date.parse(d.createdAt) < HOUR_MS,
  ).length;
  if (hour >= REVIEW_STARTS_PER_PULL_HOUR) {
    return `This PR had ${hour} reviews started in the last hour, the most allowed. A push after that starts one again.`;
  }
  const today = now.toISOString().slice(0, 10);
  const day = all.filter((d) => d.createdAt.startsWith(today)).length;
  return day >= REVIEW_STARTS_PER_DAY
    ? `This project had ${day} reviews started today, the most allowed. A push after midnight UTC starts one again.`
    : null;
}

export class ReviewDispatches {
  private readonly now: () => Date;

  constructor(private readonly deps: ReviewDispatchDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /** A PR was opened, reopened, turned ready or pushed. Resolves to one line for the log. */
  async pullRequestUpdated(
    project: Pick<Project, "id">,
    repo: string,
    number: number,
  ): Promise<string> {
    // Read now: deliveries can arrive out of order, and only the PR's current commit is reviewed.
    const pr = await this.deps.codeHost.getPullRequest(repo, number);
    if (!pr) return "skipped: the PR couldn't be read";
    const refusal = reviewRefusal(pr);
    // A fork's workflows can't write here, and a closed PR gets its next event when reopened.
    if (refusal && (pr.fromFork || pr.state !== "open")) return `skipped: ${refusal}`;
    const fromMain = await this.needsReviewFromMain(repo, number);
    // Before any refusal or cap: the PR's own workflow runs on a draft too (ADR-0762).
    if (fromMain) await this.mark(project.id, repo, number);
    if (refusal) return `skipped: ${refusal}`;
    if (!fromMain) return "skipped: the PR's own review workflows review it";
    return this.start(project.id, repo, pr);
  }

  /**
   * AI-1434 (ADR-0745): only a PR that changes a file the review jobs run (`SECRETS_CHECK_PATHS`)
   * is reviewed from the default branch, since its own reviews get no token. Every other PR has
   * them, and two reviews of each push cost twice the quota. A file list cut short counts as one.
   */
  private async needsReviewFromMain(
    repo: string,
    number: number,
    read?: Listing<ChangedFile>,
  ): Promise<boolean> {
    return changesReviewFile(read ?? (await this.deps.codeHost.listChangedFiles(repo, number)));
  }

  /** Keeps that the PR is reviewed from the default branch; written once per PR. */
  private async mark(projectId: string, repo: string, pullNumber: number): Promise<void> {
    const pull = { repo, pullNumber };
    const marked = (await this.deps.ledger.get(projectId))?.pullsFromMain ?? [];
    if (marked.some((p) => samePull(p, pull))) return;
    await this.deps.ledger.update(projectId, (s) => ({ state: markPull(s, pull), result: null }));
  }

  /**
   * AI-1434: whether both reviewers passed this exact commit. Read from the record, never from a
   * check or comment, which the PR's own workflow can write.
   */
  async passedOn(
    projectId: string,
    repo: string,
    pr: Pick<PullRequest, "number" | "headSha">,
  ): Promise<boolean> {
    const newest = await this.newestOf(projectId, repo, pr.number);
    return (
      newest?.status === "done" &&
      newest.headSha === pr.headSha &&
      REVIEWERS.every((role) =>
        newest.results.some((r) => r.role === role && r.verdict === "passed"),
      )
    );
  }

  /**
   * AI-1518 (ADR-0762): whether the PR is reviewed from the default branch, so nothing its own
   * workflows write counts as a review of it: it changes a file the review jobs run, or was seen
   * doing so before. The second holds after the PR drops that change, since a run of its
   * earlier commit can still write a comment. Reads the record first, then the files.
   */
  async reviewedFromMain({
    projectId,
    repo,
    pr,
    files,
  }: Omit<ReviewedHead, "pr"> & {
    pr: Pick<PullRequest, "number">;
  }): Promise<boolean> {
    if (this.deps.repo !== undefined && !sameRepo(this.deps.repo, repo)) return false;
    const state = await this.deps.ledger.get(projectId);
    if (pullFromMain(state, { repo, pullNumber: pr.number })) return true;
    return this.needsReviewFromMain(repo, pr.number, files);
  }

  /** The kept reviews of this exact commit, from the record; null: none was started for the PR. */
  async reviewsOn({ projectId, repo, pr }: ReviewedHead): Promise<MainReviews | null> {
    if (this.deps.repo !== undefined && !sameRepo(this.deps.repo, repo)) return null;
    const newest = await this.newestOf(projectId, repo, pr.number);
    if (!newest) return null;
    const { status, endedAt } = newest;
    if (newest.headSha !== pr.headSha || (status !== "open" && status !== "done")) {
      return { status: "none", endedAt: null, results: [] };
    }
    if (status === "open") return { status, endedAt: null, results: [] };
    const kept = await this.deps.ledger.getReviews(projectId, repo, pr.number);
    const text = (role: ReviewerRole) =>
      kept.find((r) => r.role === role && r.headSha === pr.headSha)?.body ?? null;
    return { status, endedAt, results: newest.results.map((r) => ({ ...r, text: text(r.role) })) };
  }

  /** The repo's PRs reviewed from the default branch, and whether a reviewer completed one of them. */
  async pullsReviewed(projectId: string, repo: string): Promise<PullsReviewed> {
    const state = await this.deps.ledger.get(projectId);
    const own = (state?.dispatches ?? []).filter((d) => sameRepo(d.repo, repo));
    const marked = (state?.pullsFromMain ?? []).filter((p) => sameRepo(p.repo, repo));
    return {
      pulls: new Set([...own, ...marked].map((d) => d.pullNumber)),
      completed: own.some((d) => d.results.some((r) => completed(r.verdict))),
    };
  }

  private async newestOf(projectId: string, repo: string, number: number) {
    return (await this.dispatches(projectId)).findLast(
      (d) => sameRepo(d.repo, repo) && d.pullNumber === number,
    );
  }

  /** What an open review's own run may read; `starting` until its run id is saved; null: refused. */
  async read(
    projectId: string,
    repo: string,
    id: string,
    runId: string,
  ): Promise<ReviewDispatchView | "starting" | null> {
    const found = (await this.dispatches(projectId)).find((d) => d.id === id);
    if (!found || found.status !== "open" || !sameRepo(found.repo, repo)) return null;
    if (found.runId === null) return "starting";
    if (found.runId !== runId) return null;
    return {
      repo: found.repo,
      pullNumber: found.pullNumber,
      headSha: found.headSha,
      baseRef: found.baseRef,
      previous: await this.deps.ledger.getReviews(projectId, repo, found.pullNumber),
    };
  }

  /** The secrets check's question (AI-1433): is this run the one started for an open review? */
  async isOpenRun(projectId: string, repo: string, runId: string): Promise<boolean> {
    return (await this.dispatches(projectId)).some(
      (d) => d.status === "open" && d.runId === runId && sameRepo(d.repo, repo),
    );
  }

  /** Takes a run's result, once. False: the review isn't open, or it's another run's or commit's. */
  async report(
    projectId: string,
    repo: string,
    id: string,
    runId: string,
    report: ReviewDispatchReport,
  ): Promise<boolean> {
    const endedAt = this.now().toISOString();
    const done = await this.deps.ledger.update<ReviewDispatch | null>(projectId, (state) => {
      const all = state?.dispatches ?? [];
      const found = all.find(
        (d) =>
          d.id === id &&
          d.status === "open" &&
          d.runId === runId &&
          d.headSha === report.headSha &&
          sameRepo(d.repo, repo),
      );
      if (!found) return { state: { ...state, dispatches: all }, result: null };
      const settled: ReviewDispatch = {
        ...found,
        status: "done",
        endedAt,
        results: report.results.map(({ role, verdict }) => ({ role, verdict })),
      };
      return {
        state: { ...state, dispatches: all.map((d) => (d.id === id ? settled : d)) },
        result: settled,
      };
    });
    if (!done) return false;
    await this.keepReviews(projectId, done, report);
    // Before the checks: a finished check makes the merge check and the fix tasks look.
    await this.recordFindings(projectId, done, report);
    for (const { role, verdict, body } of report.results) {
      await this.post(done, reviewFinished(role, verdict, body));
      await this.comment(done, role, body);
    }
    return true;
  }

  /** AI-1518: a review that sent no findings, or wasn't completed, leaves the recorded ones. */
  private async recordFindings(
    projectId: string,
    done: ReviewDispatch,
    report: ReviewDispatchReport,
  ): Promise<void> {
    const { repo, pullNumber, headSha } = done;
    for (const { role, verdict, findings } of report.results) {
      if (!findings || !completed(verdict)) continue;
      try {
        const review = { projectId, repo, pullNumber, reviewer: role, headSha, findings };
        await this.deps.recordFindings?.(review);
      } catch (err) {
        log("review findings not recorded", done, err);
      }
    }
  }

  /** The App's comment for people, one per reviewer. Not posted: logged, the record counts. */
  private async comment(d: ReviewDispatch, role: ReviewerRole, body: string): Promise<void> {
    try {
      const { marker, text } = reviewMainComment(role, d.headSha, body);
      const put = await this.deps.codeHost.putAppComment(d.repo, d.pullNumber, marker, text);
      if (!put) throw new Error("the PR or the App's installation wasn't found");
    } catch (err) {
      log("review comment not posted", d, err);
    }
  }

  /**
   * Ends reviews with no result in time, and those the host refused to start. Starts them again
   * while the PR is still open on that commit, up to `REVIEW_ATTEMPTS_PER_COMMIT`. Returns how
   * many it ended and how many it started again.
   */
  async sweep(projectId: string): Promise<{ lost: number; restarted: number }> {
    const now = this.now();
    const stale = (d: ReviewDispatch, _: number, all: ReviewDispatch[]) =>
      (d.status === "open" && now.getTime() - Date.parse(d.createdAt) >= REVIEW_LOST_AFTER_MS) ||
      retryable(d, all);
    // A plain read first: most passes find nothing, and then nothing is written.
    if (!(await this.dispatches(projectId)).some(stale)) return { lost: 0, restarted: 0 };
    // Ended as `not_started`, which later passes take again: whatever fails below, nothing is lost.
    const lost = await this.deps.ledger.update<ReviewDispatch[]>(projectId, (state) => {
      const all = state?.dispatches ?? [];
      return {
        state: {
          ...state,
          dispatches: all.map((d, i) => (stale(d, i, all) ? ended(d, "not_started", now) : d)),
        },
        result: all.filter(stale),
      };
    });
    let restarted = 0;
    for (const d of lost) {
      try {
        await this.cancelRun(d);
        if (await this.restart(projectId, d)) restarted += 1;
      } catch (err) {
        log("lost review not started again", d, err);
      }
    }
    return { lost: lost.length, restarted };
  }

  /** Starts a lost or refused review again, gives it up, or leaves it for the next pass. */
  private async restart(projectId: string, lost: ReviewDispatch): Promise<boolean> {
    const giveUp = () => this.change(projectId, lost.id, (d) => ({ ...d, status: "lost" }));
    const stop = async (why: string) => {
      await this.postBoth(lost, (role) => reviewStopped(role, `${why} Push to try again.`));
      await giveUp();
      return false;
    };
    if (lost.attempt >= REVIEW_ATTEMPTS_PER_COMMIT) {
      return stop(`${lost.attempt} runs on this commit ended with no result.`);
    }
    const pr = await this.deps.codeHost
      .getPullRequest(lost.repo, lost.pullNumber)
      .catch((err: unknown) => (log("lost review's PR not read", lost, err), null));
    const age = this.now().getTime() - Date.parse(lost.createdAt);
    if (!pr && age < REVIEW_RETRY_FOR_MS) return false;
    if (pr && !reviewRefusal(pr) && pr.headSha === lost.headSha) {
      const outcome = await this.start(projectId, lost.repo, pr);
      // Its check already says which cap and when a push starts one.
      if (outcome === OVER_A_CAP) await giveUp();
      return outcome.startsWith("started");
    }
    return stop(
      lost.runId === null
        ? "The review run couldn't be started."
        : "The review run ended with no result.",
    );
  }

  private async start(projectId: string, repo: string, pr: PullRequest): Promise<string> {
    const now = this.now();
    const dispatch: ReviewDispatch = {
      id: crypto.randomUUID(),
      repo,
      pullNumber: pr.number,
      headSha: pr.headSha,
      baseRef: pr.baseRef,
      attempt: 1,
      runId: null,
      status: "open",
      results: [],
      createdAt: now.toISOString(),
      endedAt: null,
    };
    let dropped: ReviewDispatch[] = [];
    const decision = await this.deps.ledger.update<Decision>(projectId, (state) => {
      const update = decide(state?.dispatches ?? [], dispatch, now);
      const kept = update.state.dispatches.slice(-REVIEW_DISPATCHES_MAX);
      dropped = update.state.dispatches.slice(0, -REVIEW_DISPATCHES_MAX);
      const pulls = new Set(kept.map(pullKey));
      dropped = dropped.filter((d) => !pulls.has(pullKey(d)));
      return { state: { ...state, dispatches: kept }, result: update.result };
    });
    if (decision.kind === "known")
      return "skipped: this commit's reviews already started, or used all their attempts";
    // The kept review text goes with the PR's last record, so it can't pile up.
    for (const d of dropped) {
      await this.deps.ledger.putReviews(projectId, d.repo, d.pullNumber, []);
    }
    let outcome: string;
    if (decision.kind === "capped") {
      await this.postBoth(dispatch, (role) => reviewStopped(role, decision.why));
      outcome = OVER_A_CAP;
    } else {
      outcome = await this.dispatch(projectId, decision.next);
    }
    for (const d of decision.ended) {
      await this.cancelRun(d);
      await this.postBoth(d, (role) => reviewStopped(role, "The PR has a newer commit."));
    }
    return outcome;
  }

  /** Starts the workflow and saves its run id, which the run waits for before it reads anything. */
  private async dispatch(projectId: string, dispatch: ReviewDispatch): Promise<string> {
    try {
      const run = await this.deps.codeHost.dispatchWorkflow(
        dispatch.repo,
        REVIEW_DISPATCH_WORKFLOW,
        { pr_number: String(dispatch.pullNumber), dispatch_id: dispatch.id },
      );
      if (!run) throw new Error("the repository isn't connected");
      const saved = await this.change(projectId, dispatch.id, (d) => ({ ...d, runId: run.id }));
      if (saved?.status !== "open") {
        // A newer commit ended this review before its run id was known, so nobody else can.
        await this.cancelRun({ ...dispatch, runId: run.id });
        return "skipped: the PR has a newer commit";
      }
      await this.postBoth(dispatch, (role) => reviewRunning(role, run.url));
      return `started: run ${run.id}`;
    } catch (err) {
      log("review run not started", dispatch, err);
      await this.change(projectId, dispatch.id, (d) => ended(d, "not_started", this.now()));
      await this.postBoth(dispatch, (role) =>
        reviewStopped(
          role,
          dispatch.attempt < REVIEW_ATTEMPTS_PER_COMMIT
            ? "The review run couldn't be started. It is tried again within 30 minutes."
            : "The review run couldn't be started. Push to try again.",
        ),
      );
      return "failed: the review run couldn't be started";
    }
  }

  private async keepReviews(
    projectId: string,
    done: ReviewDispatch,
    report: ReviewDispatchReport,
  ): Promise<void> {
    // Only a completed review: the next one continues from its commit.
    const finished: PullReviews = report.results
      .filter((r) => completed(r.verdict))
      .map((r) => ({ role: r.role, headSha: done.headSha, body: r.body }));
    if (finished.length === 0) return;
    const before = await this.deps.ledger.getReviews(projectId, done.repo, done.pullNumber);
    const kept = before.filter((b) => !finished.some((c) => c.role === b.role));
    await this.deps.ledger.putReviews(projectId, done.repo, done.pullNumber, [
      ...kept,
      ...finished,
    ]);
  }

  private async dispatches(projectId: string): Promise<ReviewDispatch[]> {
    return (await this.deps.ledger.get(projectId))?.dispatches ?? [];
  }

  /** Changes one record; resolves to it as saved, or null when it's gone. */
  private change(
    projectId: string,
    id: string,
    to: (d: ReviewDispatch) => ReviewDispatch,
  ): Promise<ReviewDispatch | null> {
    return this.deps.ledger.update<ReviewDispatch | null>(projectId, (state) => {
      const dispatches = (state?.dispatches ?? []).map((d) => (d.id === id ? to(d) : d));
      return {
        state: { ...state, dispatches },
        result: dispatches.find((d) => d.id === id) ?? null,
      };
    });
  }

  private async postBoth(
    d: ReviewDispatch,
    check: (role: ReviewerRole) => CommitCheck,
  ): Promise<void> {
    for (const role of REVIEWERS) await this.post(d, check(role));
  }

  /** A check that can't be posted is logged: the record is what counts. */
  private async post(d: ReviewDispatch, check: CommitCheck): Promise<void> {
    try {
      await this.deps.codeHost.postCheck(d.repo, d.headSha, check);
    } catch (err) {
      log("review check not posted", d, err);
    }
  }

  private async cancelRun(d: ReviewDispatch): Promise<void> {
    if (d.runId === null) return;
    try {
      await this.deps.codeHost.cancelWorkflowRun(d.repo, d.runId);
    } catch (err) {
      log("review run not cancelled", d, err);
    }
  }
}

const ended = (d: ReviewDispatch, status: ReviewDispatch["status"], now: Date): ReviewDispatch => ({
  ...d,
  status,
  endedAt: now.toISOString(),
});

/**
 * The sweep tries it again (AI-1477): its start was refused or its run was lost, with attempts
 * left and no newer record of the PR.
 */
const retryable = (d: ReviewDispatch, all: ReviewDispatch[]) =>
  d.status === "not_started" &&
  d.attempt < REVIEW_ATTEMPTS_PER_COMMIT &&
  all.findLast((other) => pullKey(other) === pullKey(d)) === d;

/**
 * Whether `next` starts, as which attempt on its commit; it ends the PR's older open reviews. Pure.
 */
function decide(all: ReviewDispatch[], next: ReviewDispatch, now: Date): Update {
  const pull = pullKey(next);
  // A review stopped for a newer commit doesn't count: the PR may be back on it.
  const sameCommit = all.filter(
    (d) => pullKey(d) === pull && d.headSha === next.headSha && d.status !== "superseded",
  );
  const known =
    sameCommit.length >= REVIEW_ATTEMPTS_PER_COMMIT ||
    sameCommit.some((d) => d.status === "open" || d.status === "done");
  if (known) return { state: { dispatches: all }, result: { kind: "known" } };
  const older = (d: ReviewDispatch) => d.status === "open" && pullKey(d) === pull;
  const before = all.filter(older);
  const rest = all.map((d) => (older(d) ? ended(d, "superseded", now) : d));
  const why = capReached(all, pull, now);
  if (why) return { state: { dispatches: rest }, result: { kind: "capped", why, ended: before } };
  const started = { ...next, attempt: sameCommit.length + 1 };
  return {
    state: { dispatches: [...rest, started] },
    result: { kind: "start", next: started, ended: before },
  };
}

function log(message: string, d: ReviewDispatch, err: unknown): void {
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message,
      component: "review-dispatch",
      repo: d.repo,
      pr: d.pullNumber,
      dispatchId: d.id,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    }),
  );
}
