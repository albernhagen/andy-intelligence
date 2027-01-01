import {
  REVIEW_DISPATCHES_MAX,
  type CodeHost,
  type ChangedFile,
  type Listing,
  type Project,
  type PullRequest,
  type PullRequestEvent,
  type PullReviews,
  type ReportedFindings,
  type ReviewCheckReason,
  type ReviewDispatch,
  type ReviewDispatchLedger,
  type ReviewDispatchReport,
  type ReviewDispatchState,
  type ReviewDispatchVerdict,
  type ReviewDispatchView,
  type ReviewerRole,
} from "@andy/contracts";
import { capReached, pullKey } from "./review-caps";
import {
  REVIEWERS,
  reviewFinished,
  reviewMainComment,
  reviewRunning,
} from "./review-dispatch-checks";
import { ReviewOverrides } from "./review-overrides";
import {
  changesReviewFile,
  markPull,
  needsReviewFromMain,
  pullFromMain,
  samePull,
  startsReviews,
} from "./review-pull-marks";
import { AFTER_EDIT, KNOWN, OpenPullReviews } from "./review-open-pulls";
import { RequiredReviews, isDependabots } from "./review-required";
import {
  ReviewChecks,
  completed,
  logReview,
  mayRepeat,
  resultsOf,
  sameCommit,
  sameHead,
  textsDropped,
  textsOn,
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
 * read from a comment: the App's comment with it (AI-1518) is a copy for people.
 */

/** Starts per commit: the first, then again after a lost run or a description edit. */
export const REVIEW_ATTEMPTS_PER_COMMIT = 3;
/** No result after this long: the run is lost. Its jobs' own time limits add up to 35 minutes. */
export const REVIEW_LOST_AFTER_MS = 45 * 60 * 1000;
/** How long the sweep keeps a review whose PR can't be read, before it gives up. */
const REVIEW_RETRY_FOR_MS = 24 * 60 * 60 * 1000;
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
  results: {
    role: ReviewerRole;
    verdict: ReviewDispatchVerdict;
    text: string | null;
    /** The owner accepted its findings, or they moved to tickets (ADR-0759). Not a pass. */
    settled: boolean;
  }[];
}

export interface ReviewDispatchDeps {
  ledger: ReviewDispatchLedger;
  codeHost: Pick<
    CodeHost,
    | "getPullRequest"
    | "listChangedFiles"
    | "getRepo"
    | "readFile"
    | "dispatchWorkflow"
    | "postCheck"
    | "putAppComment"
    | "cancelWorkflowRun"
    | "removeReviewLabels"
    | "listRequiredChecks"
    | "listHeadChecks"
    | "listOpenPullRequestSummaries"
    | "listPullRequestCommits"
  >;
  /** AI-1520: this control plane's App id, which a repo's branch rules may name; absent: none. */
  appId?: (() => Promise<string | null>) | undefined;
  /** AI-1520: the repo with the higher daily cap; absent: none has it. */
  platformRepo?: string | undefined;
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

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const pullOf = ({ pullNumber }: ReviewDispatch) => ({ pullNumber });

/** The reviewers a record's run runs. */
const reviewersOf = (d: ReviewDispatch): readonly ReviewerRole[] => d.reviewers ?? REVIEWERS;

export class ReviewDispatches {
  private readonly now: () => Date;
  private readonly checks: ReviewChecks;
  /** AI-1519: the owner's accepted labels, and findings moved to tickets. */
  readonly overrides: ReviewOverrides;
  private readonly required: RequiredReviews;
  private readonly openPulls: OpenPullReviews;

  constructor(private readonly deps: ReviewDispatchDeps) {
    this.now = deps.now ?? (() => new Date());
    this.required = new RequiredReviews(deps.codeHost, deps.appId ?? (() => Promise.resolve(null)));
    const fromApp = (repo: string) => this.required.fromApp(repo);
    this.checks = new ReviewChecks(deps.ledger, deps.codeHost, fromApp);
    this.overrides = new ReviewOverrides(deps, this.checks, this.now, {
      fromApp,
      again: (id, repo, number) => this.pullRequestUpdated({ id }, repo, number),
    });
    this.openPulls = new OpenPullReviews(deps, this.checks, this.required, {
      update: (id, repo, number) => this.pullRequestUpdated({ id }, repo, number),
      start: (...args) => this.start(...args),
      mark: (...args) => this.mark(...args),
      refusal: (...args) => this.refusal(...args),
      capOn: (...args) => this.capOn(...args),
    });
  }

  /** AI-1520: one sweep of a repo's open PRs; returns how many it acted on. */
  catchUp(projectId: string, repo: string): Promise<number> {
    return this.openPulls.catchUp(projectId, repo);
  }

  /** Why a PR gets no review from the default branch; null when it may. */
  private async refusal(repo: string, pr: PullRequest): Promise<string | null> {
    const why = prEvalRefusal(pr);
    if (why) return why;
    // As the required reviews: Dependabot's PRs are covered by dependency review and CodeQL.
    return (await isDependabots(this.deps.codeHost, repo, pr)) ? "the PR is Dependabot's" : null;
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
    if (await this.required.fromApp(repo)) return this.openPulls.update(project.id, repo, pr);
    const refusal = await this.refusal(repo, pr);
    // A fork's workflows can't write here.
    if (refusal && pr.fromFork) return `skipped: ${refusal}`;
    const changed = await changesReviewFile(this.deps.codeHost, repo, number);
    const starts = changed && (await startsReviews(this.deps.codeHost, repo));
    // Before any refusal or cap: the PR's own workflow ran on a draft, or on a PR closed since, too (ADR-0762).
    if (starts) await this.mark(project.id, repo, number);
    if (refusal) return `skipped: ${refusal}`;
    // Two reviews of each push cost twice the quota, so every other PR only gets its own.
    if (!changed) return "skipped: the PR's own review workflows review it";
    if (!starts) return "skipped: the repo is private, or its main has no review workflow";
    return this.start(project.id, repo, pr);
  }

  /** The cap that stops a start on this PR now, or null. */
  private capOn(all: ReviewDispatch[], pull: Pick<ReviewDispatch, "repo" | "pullNumber">) {
    return capReached(all, pull, this.now(), this.deps.platformRepo);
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
    const refusal = await this.refusal(repo, pr);
    if (refusal) return `skipped: ${refusal}`;
    if (pr.headSha !== headSha) return "skipped: the PR has a newer commit";
    return this.start(project.id, repo, pr, AFTER_EDIT);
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
   * check or comment, which the PR's own workflow can write. An accepted label or moved findings
   * (AI-1519) don't make a failed review a pass here.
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
   * earlier commit can still write a comment. Reads the record first, then the files, then whether
   * the repo has these reviews (AI-1521): in one without them nothing is kept, so its own count.
   * AI-1520: every PR is, where the branch rules take both review checks from this App.
   */
  async reviewedFromMain({
    projectId,
    repo,
    pr,
    files,
  }: Omit<ReviewedHead, "pr"> & {
    pr: Pick<PullRequest, "number">;
  }): Promise<boolean> {
    const state = await this.deps.ledger.get(projectId);
    if (pullFromMain(state, { repo, pullNumber: pr.number })) return true;
    if (await this.required.fromApp(repo)) return true;
    return needsReviewFromMain(this.deps.codeHost, repo, pr.number, files);
  }

  /** The kept reviews of this exact commit, from the record; null: none was started for the PR. */
  async reviewsOn({ projectId, repo, pr }: ReviewedHead): Promise<MainReviews | null> {
    const state = await this.deps.ledger.get(projectId);
    const commit = { repo, pullNumber: pr.number, headSha: pr.headSha };
    const found = await this.recordsOn(state, commit);
    if (!found) return null;
    const { records, same } = found;
    const none: MainReviews = { status: "none", endedAt: null, results: [] };
    if (records.some((d) => d.status === "open")) return { ...none, status: "open" };
    // A second review that gave no result leaves the first one standing (AI-1519).
    const done = records.findLast((d) => d.status === "done");
    if (!done) return none;
    const kept = await textsOn(this.deps.ledger, projectId, { ...commit, ...pullOf(done) });
    const text = (role: ReviewerRole) => kept.find((r) => r.role === role)?.body ?? null;
    const overrides = state?.overrides?.filter((o) => same(o, commit)) ?? [];
    const settled = (role: ReviewerRole) =>
      overrides.some(
        (o) =>
          o.labels.some((l) => l.role === role && l.accepted) ||
          (role === "adversarial" && !!o.moved),
      );
    return {
      status: "done",
      endedAt: done.endedAt,
      results: done.results.map((r) => ({ ...r, text: text(r.role), settled: settled(r.role) })),
    };
  }

  /**
   * The records that say how the PR's commit was reviewed, and which overrides go with them: every
   * PR's on that commit where a commit is reviewed once (AI-1520), else the PR's own while its
   * newest is of that commit. Null: the PR has none.
   */
  private async recordsOn(
    state: ReviewDispatchState | null,
    commit: ReviewedCommit,
  ): Promise<{ records: ReviewDispatch[]; same: typeof sameCommit } | null> {
    const all = state?.dispatches ?? [];
    const onCommit = all.filter((d) => sameHead(d, commit));
    if (onCommit.length > 0 && (await this.required.fromApp(commit.repo))) {
      return { records: onCommit, same: sameHead };
    }
    const newest = all.findLast((d) => samePull(d, commit));
    if (!newest) return null;
    const own = sameCommit(newest, commit) ? all.filter((d) => sameCommit(d, commit)) : [];
    return { records: own, same: sameCommit };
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
    // Before the checks: a finished check makes the merge check and the fix tasks look.
    await this.recordFindings(projectId, done, ran);
    for (const { role, verdict, body } of ran) {
      const noAnswer = done.reviewers !== undefined && !completed(verdict);
      const news = noAnswer
        ? { note: "The review after the description edit gave no result, so this one stands." }
        : { check: (required: boolean) => reviewFinished(role, required, verdict, body) };
      await this.checks.show(projectId, done, role, news);
      if (!noAnswer) await this.comment(done, role, body);
    }
    return true;
  }

  /** AI-1518: a review that sent no findings, or wasn't completed, leaves the recorded ones. */
  private async recordFindings(
    projectId: string,
    done: ReviewDispatch,
    results: ReviewDispatchReport["results"],
  ): Promise<void> {
    const { repo, pullNumber, headSha } = done;
    for (const { role, verdict, findings } of results) {
      if (!findings || !completed(verdict)) continue;
      try {
        const review = { projectId, repo, pullNumber, reviewer: role, headSha, findings };
        await this.deps.recordFindings?.(review);
      } catch (err) {
        logReview("review findings not recorded", done, err);
      }
    }
  }

  /** The App's comment for people, one per reviewer. Not posted: logged, the record counts. */
  private async comment(d: ReviewDispatch, role: ReviewerRole, body: string): Promise<void> {
    try {
      const required = await this.required.fromApp(d.repo);
      const { marker, text } = reviewMainComment(role, required, d.headSha, body);
      const put = await this.deps.codeHost.putAppComment(d.repo, d.pullNumber, marker, text);
      if (!put) throw new Error("the PR or the App's installation wasn't found");
    } catch (err) {
      logReview("review comment not posted", d, err);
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
        logReview("lost review not started again", d, err);
      }
    }
    return { lost: lost.length, restarted };
  }

  /** Starts a lost or refused review again, gives it up, or leaves it for the next pass. */
  private async restart(projectId: string, lost: ReviewDispatch): Promise<boolean> {
    const giveUp = () => this.change(projectId, lost.id, (d) => ({ ...d, status: "lost" }));
    const stop = async (why: string, reason?: ReviewCheckReason) => {
      await this.stopped(projectId, lost, `${why} Push to try again.`, reason);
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
    const [pr, starts, required] = await Promise.all([
      this.deps.codeHost.getPullRequest(lost.repo, lost.pullNumber),
      startsReviews(this.deps.codeHost, lost.repo),
      this.required.fromApp(lost.repo),
    ]).catch((err: unknown) => {
      logReview("lost review's PR not read", lost, err);
      return [null, false, false] as const;
    });
    const age = this.now().getTime() - Date.parse(lost.createdAt);
    if (!pr && age < REVIEW_RETRY_FOR_MS) return false;
    const outcome = pr && (await this.startAgain(projectId, lost, pr, { starts, required }));
    if (outcome) {
      // Over a cap: its check already says which, and `catchUp` starts it later. Known: the owner
      // accepted the findings meanwhile, or they moved to tickets (AI-1519).
      if (outcome.startsWith("skipped")) await giveUp();
      return outcome.startsWith("started");
    }
    return stop(
      lost.runId === null
        ? "The review run couldn't be started."
        : "The review run ended with no result.",
      // The PR moved on: as above, for another PR on the old commit.
      pr && pr.headSha !== lost.headSha ? "retrying" : undefined,
    );
  }

  /** Starts a lost review again while the PR is on its commit; null: it gets none now. */
  private async startAgain(
    projectId: string,
    lost: ReviewDispatch,
    pr: PullRequest,
    { starts, required }: { starts: boolean; required: boolean },
  ): Promise<string | null> {
    if (pr.headSha !== lost.headSha) return null;
    // AI-1520: a PR that is a draft now, say, gets that reason instead of a failed check.
    if (required && !lost.reviewers) return this.openPulls.update(projectId, lost.repo, pr);
    if (!starts || (await this.refusal(lost.repo, pr))) return null;
    return this.start(projectId, lost.repo, pr, lost.reviewers);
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
    const oncePerCommit = await this.required.fromApp(repo);
    let dropped: ReturnType<typeof textsDropped> = [];
    const decision = await this.deps.ledger.update<Decision>(projectId, (state) => {
      const all = state ?? { dispatches: [] };
      const why = this.capOn(all.dispatches, dispatch);
      const update = decide(all, dispatch, now, { why, oncePerCommit });
      const kept = update.state.dispatches.slice(-REVIEW_DISPATCHES_MAX);
      dropped = textsDropped(update.state.dispatches.slice(0, -REVIEW_DISPATCHES_MAX), kept);
      return { state: { ...update.state, dispatches: kept }, result: update.result };
    });
    if (decision.kind === "known") return KNOWN;
    // A kept review text goes with its PR's or commit's last record, so it can't pile up.
    for (const d of dropped) await this.deps.ledger.putReviews(projectId, d.repo, d.of, []);
    let outcome: string;
    if (decision.kind === "capped") {
      await this.stopped(projectId, dispatch, decision.why, "capped");
      outcome = OVER_A_CAP;
    } else {
      outcome = await this.dispatch(projectId, decision.next);
    }
    for (const d of decision.ended) {
      await this.cancelRun(d);
      // `retrying`: another PR on that commit now has no review, and the sweep gets it one.
      await this.stopped(projectId, d, "The PR has a newer commit.", "retrying");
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
          : { check: (required: boolean) => reviewRunning(role, required, run.url) };
        await this.checks.show(projectId, dispatch, role, news);
      }
      return `started: run ${run.id}`;
    } catch (err) {
      logReview("review run not started", dispatch, err);
      await this.change(projectId, dispatch.id, (d) => ended(d, "not_started", this.now()));
      if (dispatch.attempt < REVIEW_ATTEMPTS_PER_COMMIT) {
        const why = "The review run couldn't be started. It is tried again within 30 minutes.";
        await this.stopped(projectId, dispatch, why, "retrying");
      } else {
        const why = "The review run couldn't be started. Push to try again.";
        await this.stopped(projectId, dispatch, why);
      }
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
    // By PR for its next review, and by commit for every PR that shows this one (AI-1520).
    for (const of of [d.pullNumber, d.headSha]) {
      const before = await this.deps.ledger.getReviews(projectId, d.repo, of);
      const kept = before.filter((b) => !next.some((c) => c.role === b.role));
      await this.deps.ledger.putReviews(projectId, d.repo, of, [...kept, ...next]);
    }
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
  private async stopped(
    projectId: string,
    d: ReviewDispatch,
    why: string,
    reason?: ReviewCheckReason,
  ): Promise<void> {
    const news = { note: why, ...(reason ? { reason } : {}) };
    for (const role of reviewersOf(d)) await this.checks.show(projectId, d, role, news);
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
 * `why`: the cap that stops it, or null. `oncePerCommit`: another PR's review of the commit, running
 * or done, is this one's too (AI-1520). Judged here, in the ledger's transaction, because two PRs
 * can be updated at once.
 */
function decide(
  state: ReviewDispatchState,
  next: ReviewDispatch,
  now: Date,
  { why, oncePerCommit }: { why: string | null; oncePerCommit: boolean },
): Update {
  const all = state.dispatches;
  // A review stopped for a newer commit doesn't count: the PR may be back on it.
  const before = all.filter((d) => sameCommit(d, next) && d.status !== "superseded");
  const settled = next.reviewers
    ? !mayRepeat(state, next)
    : (oncePerCommit ? all.filter((d) => sameHead(d, next)) : before).some(
        (d) => d.status === "open" || d.status === "done",
      );
  if (settled || before.length >= REVIEW_ATTEMPTS_PER_COMMIT) {
    return { state, result: { kind: "known" } };
  }
  const older = (d: ReviewDispatch) => d.status === "open" && samePull(d, next);
  const stopped = all.filter(older);
  const rest = all.map((d) => (older(d) ? ended(d, "superseded", now) : d));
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
