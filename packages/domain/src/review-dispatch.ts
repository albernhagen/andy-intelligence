import {
  REVIEW_DISPATCHES_MAX,
  type CodeHost,
  type Project,
  type PullRequest,
  type PullRequestEvent,
  type PullReviews,
  type ReviewDispatch,
  type ReviewDispatchLedger,
  type ReviewDispatchReport,
  type ReviewDispatchState,
  type ReviewDispatchVerdict,
  type ReviewDispatchView,
  type ReviewerRole,
} from "@andy/contracts";
import { REVIEWERS, reviewFinished, reviewRunning } from "./review-dispatch-checks";
import { ReviewOverrides, reviewedFromMain } from "./review-overrides";
import {
  ReviewChecks,
  acceptedOn,
  logReview,
  overrideOn,
  sameCommit,
  samePull,
  verdictOn,
  type ReviewedCommit,
} from "./review-standing";
import { REVIEW_DISPATCH_WORKFLOW } from "./run-gate";
import { prEvalRefusal } from "./task-eval-runs";

/**
 * AI-1433 (ADR-0715): both PR reviews, started by the control plane from the default branch's own
 * workflow, so a PR that changes the review code is still reviewed, by code it can't change.
 *
 * The ledger's record says which commit a run reviews. A run is told its commit only from there,
 * and its result counts only while the record is open, so a late result for an older commit or a
 * run nobody here started changes nothing. The newest review of each PR is kept here too and never
 * read from a comment.
 */

/** Starts per PR per hour, retries included (ADR-0191: automatic spend). */
export const REVIEW_STARTS_PER_PULL_HOUR = 6;
/** Starts per project per UTC day, retries included. */
export const REVIEW_STARTS_PER_DAY = 60;
/** Starts per commit: the first, then again after a lost run or a description edit. */
export const REVIEW_ATTEMPTS_PER_COMMIT = 3;
/** No result after this long: the run is lost. Its jobs' own time limits add up to 35 minutes. */
export const REVIEW_LOST_AFTER_MS = 45 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** How long the sweep keeps a review whose PR can't be read, before it gives up. */
const REVIEW_RETRY_FOR_MS = 24 * HOUR_MS;
const OVER_A_CAP = "skipped: over a cap";
const KNOWN = "skipped: this commit's reviews already started, or used all their attempts";

export interface ReviewDispatchDeps {
  ledger: ReviewDispatchLedger;
  codeHost: Pick<
    CodeHost,
    | "getPullRequest"
    | "listChangedFiles"
    | "dispatchWorkflow"
    | "postCheck"
    | "cancelWorkflowRun"
    | "removeReviewLabels"
  >;
  now?: (() => Date) | undefined;
}

type Decision =
  | { kind: "known" }
  | { kind: "capped"; why: string; ended: ReviewDispatch[] }
  | { kind: "start"; next: ReviewDispatch; ended: ReviewDispatch[] };

type Update = { state: ReviewDispatchState; result: Decision };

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

/** The review a description edit starts again: its findings can be about the description. */
const AFTER_EDIT: ReviewerRole[] = ["adversarial"];
/** The reviewers a record's run runs. */
const reviewersOf = (d: ReviewDispatch): readonly ReviewerRole[] => d.reviewers ?? REVIEWERS;

export class ReviewDispatches {
  private readonly now: () => Date;
  private readonly checks: ReviewChecks;
  /** AI-1519: the owner's accepted labels, and findings moved to tickets. */
  readonly overrides: ReviewOverrides;

  constructor(private readonly deps: ReviewDispatchDeps) {
    this.now = deps.now ?? (() => new Date());
    this.checks = new ReviewChecks(deps.ledger, deps.codeHost);
    this.overrides = new ReviewOverrides(deps, this.checks, this.now);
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
    if (refusal) return `skipped: ${refusal}`;
    // Two reviews of each push cost twice the quota, so every other PR only gets its own.
    if (!(await reviewedFromMain(this.deps.codeHost, repo, number))) {
      return "skipped: the PR's own review workflows review it";
    }
    return this.start(project.id, repo, pr);
  }

  /**
   * AI-1519: a person changed the PR's description, which the adversarial review reads. When that
   * review failed on this commit it runs again, with the first one's findings; its check stays
   * failed until the second one passes. Resolves to one line for the log.
   */
  async descriptionEdited(project: Pick<Project, "id">, event: PullRequestEvent): Promise<string> {
    const { change, repo } = event;
    const { number, headSha } = event.pullRequest;
    if (!change?.description) return "skipped: the description is the same";
    if (change.by === "bot") return "skipped: a bot's edit";
    const commit = { repo, pullNumber: number, headSha };
    // A plain read first: most edits are of PRs with no failed review.
    const state = await this.deps.ledger.get(project.id);
    if (!state || !mayRepeat(state, commit)) return "skipped: no failed review of this commit";
    const pr = await this.deps.codeHost.getPullRequest(repo, number);
    if (!pr) return "skipped: the PR couldn't be read";
    const refusal = reviewRefusal(pr);
    if (refusal) return `skipped: ${refusal}`;
    if (pr.headSha !== headSha) return "skipped: the PR has a newer commit";
    return this.start(project.id, repo, pr, AFTER_EDIT);
  }

  /**
   * AI-1434: whether both reviewers passed this exact commit. Read from the record, never from a
   * check or comment, which the PR's own workflow can write. An accepted label or moved findings
   * (AI-1519) don't make a failed review a pass here.
   */
  async passedOn(
    projectId: string,
    repo: string,
    pr: Pick<PullRequest, "number" | "headSha">,
  ): Promise<boolean> {
    const newest = (await this.dispatches(projectId)).findLast((d) =>
      samePull(d, { repo, pullNumber: pr.number }),
    );
    return (
      newest?.status === "done" &&
      newest.headSha === pr.headSha &&
      REVIEWERS.every((role) =>
        newest.results.some((r) => r.role === role && r.verdict === "passed"),
      )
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
      ...(found.reviewers ? { reviewers: found.reviewers } : {}),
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
    const reported = (d: ReviewDispatch) =>
      d.id === id &&
      d.status === "open" &&
      d.runId === runId &&
      d.headSha === report.headSha &&
      sameRepo(d.repo, repo);
    const open = (await this.dispatches(projectId)).find(reported);
    if (!open) return false;
    const ran = report.results.filter((r) => reviewersOf(open).includes(r.role));
    // The texts first: a settled verdict never stands beside an older review's findings.
    await this.keepReviews(projectId, open, ran);
    const endedAt = this.now().toISOString();
    const done = await this.deps.ledger.update<ReviewDispatch | null>(projectId, (state) => {
      const all = state?.dispatches ?? [];
      const found = all.find(reported);
      if (!found) return { state: { ...state, dispatches: all }, result: null };
      const results = resultsOf({ ...state, dispatches: all }, found, report);
      const settled: ReviewDispatch = { ...found, status: "done", endedAt, results };
      return {
        state: { ...state, dispatches: all.map((d) => (d.id === id ? settled : d)) },
        result: settled,
      };
    });
    if (!done) return false;
    for (const { role, verdict, body } of ran) {
      const news =
        done.reviewers && !completed(verdict)
          ? { note: "The review after the description edit gave no result, so this one stands." }
          : { check: reviewFinished(role, verdict, body) };
      await this.checks.show(projectId, done, role, news);
    }
    return true;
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
        logReview("lost review not started again", d, err);
      }
    }
    return { lost: lost.length, restarted };
  }

  /** Starts a lost or refused review again, gives it up, or leaves it for the next pass. */
  private async restart(projectId: string, lost: ReviewDispatch): Promise<boolean> {
    const giveUp = () => this.change(projectId, lost.id, (d) => ({ ...d, status: "lost" }));
    const stop = async (why: string) => {
      await this.stopped(projectId, lost, `${why} Push to try again.`);
      await giveUp();
      return false;
    };
    if (lost.attempt >= REVIEW_ATTEMPTS_PER_COMMIT) {
      return stop(
        lost.reviewers
          ? "The review after the description edit gave no result."
          : `${lost.attempt} runs on this commit ended with no result.`,
      );
    }
    const pr = await this.deps.codeHost
      .getPullRequest(lost.repo, lost.pullNumber)
      .catch((err: unknown) => (logReview("lost review's PR not read", lost, err), null));
    const age = this.now().getTime() - Date.parse(lost.createdAt);
    if (!pr && age < REVIEW_RETRY_FOR_MS) return false;
    if (pr && !reviewRefusal(pr) && pr.headSha === lost.headSha) {
      const outcome = await this.start(projectId, lost.repo, pr, lost.reviewers);
      // Over a cap: its check already says which, and when a push starts one. Known: the owner
      // accepted the findings meanwhile, or they moved to tickets (AI-1519).
      if (outcome === OVER_A_CAP || outcome === KNOWN) await giveUp();
      return outcome.startsWith("started");
    }
    return stop(
      lost.runId === null
        ? "The review run couldn't be started."
        : "The review run ended with no result.",
    );
  }

  /** `reviewers`: only these, on a commit both already reviewed (AI-1519). */
  private async start(
    projectId: string,
    repo: string,
    pr: PullRequest,
    reviewers?: ReviewerRole[],
  ): Promise<string> {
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
      ...(reviewers ? { reviewers } : {}),
      createdAt: now.toISOString(),
      endedAt: null,
    };
    let dropped: ReviewDispatch[] = [];
    const decision = await this.deps.ledger.update<Decision>(projectId, (state) => {
      const update = decide(state ?? { dispatches: [] }, dispatch, now);
      const kept = update.state.dispatches.slice(-REVIEW_DISPATCHES_MAX);
      dropped = update.state.dispatches.slice(0, -REVIEW_DISPATCHES_MAX);
      const pulls = new Set(kept.map(pullKey));
      dropped = dropped.filter((d) => !pulls.has(pullKey(d)));
      return { state: { ...update.state, dispatches: kept }, result: update.result };
    });
    if (decision.kind === "known") return KNOWN;
    // The kept review text goes with the PR's last record, so it can't pile up.
    for (const d of dropped) {
      await this.deps.ledger.putReviews(projectId, d.repo, d.pullNumber, []);
    }
    let outcome: string;
    if (decision.kind === "capped") {
      await this.stopped(projectId, dispatch, decision.why);
      outcome = OVER_A_CAP;
    } else {
      outcome = await this.dispatch(projectId, decision.next);
    }
    for (const d of decision.ended) {
      await this.cancelRun(d);
      await this.stopped(projectId, d, "The PR has a newer commit.");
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
      for (const role of reviewersOf(dispatch)) {
        const news = dispatch.reviewers
          ? { note: "Reviewing again after a description edit.", detailsUrl: run.url }
          : { check: reviewRunning(role, run.url) };
        await this.checks.show(projectId, dispatch, role, news);
      }
      return `started: run ${run.id}`;
    } catch (err) {
      logReview("review run not started", dispatch, err);
      await this.change(projectId, dispatch.id, (d) => ended(d, "not_started", this.now()));
      await this.stopped(
        projectId,
        dispatch,
        dispatch.attempt < REVIEW_ATTEMPTS_PER_COMMIT
          ? "The review run couldn't be started. It is tried again within 30 minutes."
          : "The review run couldn't be started. Push to try again.",
      );
      return "failed: the review run couldn't be started";
    }
  }

  private async keepReviews(
    projectId: string,
    d: ReviewDispatch,
    results: ReviewDispatchReport["results"],
  ): Promise<void> {
    // Only a completed review: the next one continues from its commit.
    const next: PullReviews = results
      .filter((r) => completed(r.verdict))
      .map((r) => ({ role: r.role, headSha: d.headSha, body: r.body }));
    if (next.length === 0) return;
    const before = await this.deps.ledger.getReviews(projectId, d.repo, d.pullNumber);
    const kept = before.filter((b) => !next.some((c) => c.role === b.role));
    await this.deps.ledger.putReviews(projectId, d.repo, d.pullNumber, [...kept, ...next]);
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

  /** The run gives no result: says why, on the check of each reviewer it was started for. */
  private async stopped(projectId: string, d: ReviewDispatch, why: string): Promise<void> {
    for (const role of reviewersOf(d)) await this.checks.show(projectId, d, role, { note: why });
  }

  private async cancelRun(d: ReviewDispatch): Promise<void> {
    if (d.runId === null) return;
    try {
      await this.deps.codeHost.cancelWorkflowRun(d.repo, d.runId);
    } catch (err) {
      logReview("review run not cancelled", d, err);
    }
  }
}

const completed = (verdict: ReviewDispatchVerdict) => verdict === "passed" || verdict === "failed";

/**
 * The verdicts a run's report leaves on its record. A second review of a commit keeps the first
 * one's verdict for a reviewer it didn't run, and for one that gave no result (AI-1519).
 */
function resultsOf(
  state: ReviewDispatchState,
  found: ReviewDispatch,
  report: ReviewDispatchReport,
): ReviewDispatch["results"] {
  return report.results.map(({ role, verdict }) => {
    if (!found.reviewers) return { role, verdict };
    const ran = found.reviewers.includes(role) && completed(verdict);
    return { role, verdict: ran ? verdict : (verdictOn(state, found, role) ?? "not_reviewed") };
  });
}

/**
 * Whether a description edit may start the adversarial review of this commit again: it is the PR's
 * newest, its review finished and failed, and nothing passes that check already.
 */
function mayRepeat(state: ReviewDispatchState, commit: ReviewedCommit): boolean {
  const newest = state.dispatches.findLast((d) => samePull(d, commit));
  return (
    newest !== undefined &&
    sameCommit(newest, commit) &&
    newest.status !== "open" &&
    verdictOn(state, commit, "adversarial") === "failed" &&
    !acceptedOn(state, commit, "adversarial") &&
    !overrideOn(state, commit)?.moved
  );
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
function decide(state: ReviewDispatchState, next: ReviewDispatch, now: Date): Update {
  const all = state.dispatches;
  // A review stopped for a newer commit doesn't count: the PR may be back on it.
  const before = all.filter((d) => sameCommit(d, next) && d.status !== "superseded");
  const settled = next.reviewers
    ? !mayRepeat(state, next)
    : before.some((d) => d.status === "open" || d.status === "done");
  if (settled || before.length >= REVIEW_ATTEMPTS_PER_COMMIT) {
    return { state, result: { kind: "known" } };
  }
  const older = (d: ReviewDispatch) => d.status === "open" && samePull(d, next);
  const stopped = all.filter(older);
  const rest = all.map((d) => (older(d) ? ended(d, "superseded", now) : d));
  const why = capReached(all, pullKey(next), now);
  if (why) {
    const result: Decision = { kind: "capped", why, ended: stopped };
    return { state: { ...state, dispatches: rest }, result };
  }
  const started = { ...next, attempt: before.length + 1 };
  return {
    state: { ...state, dispatches: [...rest, started] },
    result: { kind: "start", next: started, ended: stopped },
  };
}
