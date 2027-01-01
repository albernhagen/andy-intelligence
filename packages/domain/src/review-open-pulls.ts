import type {
  ChangedFile,
  CodeHost,
  Listing,
  PullRequest,
  ReviewCheckReason,
  ReviewDispatch,
  ReviewDispatchLedger,
  ReviewerRole,
} from "@andy/contracts";
import { REVIEWERS, reviewCheckName, reviewExempt } from "./review-dispatch-checks";
import { changesReviewFile, samePull, startsReviews } from "./review-pull-marks";
import {
  catchUpOf,
  docsOnly,
  isDependabots,
  reviewedOn,
  type CatchUp,
  type RequiredReviews,
} from "./review-required";
import {
  logReview,
  type ReviewChecks,
  type ReviewNews,
  type ReviewedCommit,
} from "./review-standing";

/** Open PRs one sweep of a repo posts checks on or starts reviews of, at most. */
export const REVIEW_CATCH_UPS_PER_SWEEP = 10;
/** What starting a review answers when the commit needs none. */
export const KNOWN = "skipped: this commit's reviews already started, or used all their attempts";
/** The review a description edit starts again: its findings can be about the description. */
export const AFTER_EDIT: ReviewerRole[] = ["adversarial"];

/** What `ReviewDispatches` does for a PR, which keeps the records and the caps. */
interface ReviewRuns {
  /** As if the PR was just pushed. */
  update: (projectId: string, repo: string, number: number) => Promise<string>;
  start: (
    projectId: string,
    repo: string,
    pr: PullRequest,
    reviewers?: ReviewerRole[],
  ) => Promise<string>;
  /** Keeps that the PR is reviewed from the default branch. */
  mark: (projectId: string, repo: string, number: number) => Promise<void>;
  refusal: (repo: string, pr: PullRequest) => Promise<string | null>;
  /** The cap that stops a start on this PR now, or null. */
  capOn: (
    all: ReviewDispatch[],
    pull: Pick<ReviewDispatch, "repo" | "pullNumber">,
  ) => string | null;
}

/**
 * AI-1520 (ADR-0784): a repo's open PRs, by the App's checks on their heads: both required checks on
 * every commit where the branch rules name the App, and the sweep that catches up what is missing.
 */
export class OpenPullReviews {
  constructor(
    private readonly deps: {
      ledger: Pick<ReviewDispatchLedger, "get">;
      codeHost: Pick<
        CodeHost,
        | "getPullRequest"
        | "listChangedFiles"
        | "getRepo"
        | "readFile"
        | "listHeadChecks"
        | "listOpenPullRequestSummaries"
        | "listPullRequestCommits"
      >;
    },
    private readonly checks: ReviewChecks,
    private readonly required: RequiredReviews,
    private readonly runs: ReviewRuns,
  ) {}

  /**
   * A PR was opened, made ready or pushed where the branch rules take both review checks from this
   * App. A commit with no check is blocked there, so every one gets both, and the reason when
   * nothing reviews it. Resolves to one line for the log.
   * `mayStart` false: a finished check stands on the commit, so no review is started.
   */
  async update(projectId: string, repo: string, pr: PullRequest, mayStart = true): Promise<string> {
    if (pr.state !== "open") return "skipped: the PR isn't open";
    if (!pr.intoDefaultBranch) return "skipped: the PR doesn't target the default branch";
    const commit = { repo, pullNumber: pr.number, headSha: pr.headSha };
    const files = await this.deps.codeHost.listChangedFiles(repo, pr.number);
    const starts = await startsReviews(this.deps.codeHost, repo);
    // So its own workflows' comments still count for nothing if the rules change back (ADR-0762).
    if (
      starts &&
      !pr.fromFork &&
      (await changesReviewFile(this.deps.codeHost, repo, pr.number, files))
    ) {
      await this.runs.mark(projectId, repo, pr.number);
    }
    // A review that runs or gave a verdict says more than any reason to skip one.
    if (!reviewedOn(await this.deps.ledger.get(projectId), commit)) {
      if (pr.fromFork) {
        const why =
          "The PR comes from a fork, whose code no review agent reads. Only the repo's owner can pass this check, with the labels `security-accepted` and `review-accepted`.";
        await this.showBoth(projectId, commit, { note: why });
        return "skipped: the PR comes from a fork";
      }
      const exempt = await this.exemption(repo, pr, files);
      if (exempt) {
        const { title, why, reason } = exempt;
        for (const role of REVIEWERS) {
          const check = (required: boolean) => reviewExempt(role, required, title, why, reason);
          await this.checks.show(projectId, commit, role, { check });
        }
        return `skipped: ${title}`;
      }
      if (!starts) {
        const why =
          "The review can't be started: the repo is private, or its `main` has no review workflow (`review-dispatch.yml`). Push again once that is fixed.";
        await this.showBoth(projectId, commit, { note: why });
        return "skipped: the repo is private, or its main has no review workflow";
      }
      if (!mayStart) return "skipped: this commit has a finished review check";
    }
    const outcome = await this.runs.start(projectId, repo, pr);
    // Its checks may be missing, or still show a draft's pass.
    if (outcome === KNOWN) await this.showBoth(projectId, commit);
    return outcome;
  }

  /** Why no review looks at the PR by design, which passes its required checks; null: one does. */
  private async exemption(
    repo: string,
    pr: PullRequest,
    files: Listing<ChangedFile>,
  ): Promise<{ title: string; why: string; reason?: ReviewCheckReason } | null> {
    if (pr.draft) {
      const why = "The PR is a draft. It is reviewed once it is marked ready.";
      return { title: "Skipped: the PR is a draft", why, reason: "draft" };
    }
    if (docsOnly(files)) {
      const why = "Only docs changed (rule files such as AGENTS.md are still reviewed).";
      return { title: "Skipped: docs-only change", why };
    }
    if (!(await isDependabots(this.deps.codeHost, repo, pr))) return null;
    const why =
      "Dependabot opened this PR and signed every commit on it. Dependency review and CodeQL check it instead.";
    return { title: "Skipped: a Dependabot update", why };
  }

  /** Both reviewers' checks on a commit: what the record says, else `news`. */
  private async showBoth(
    projectId: string,
    commit: ReviewedCommit,
    news: ReviewNews | null = null,
  ): Promise<void> {
    for (const role of REVIEWERS) await this.checks.show(projectId, commit, role, news);
  }

  /**
   * AI-1520: one sweep of a repo's open PRs, by the App's own checks on their heads. Starts the
   * reviews a cap stopped, once it allows them. Where the branch rules name the App it also gives
   * every head without finished checks its review or its reason: the rules just changed, or a
   * delivery or a post was lost. At most `REVIEW_CATCH_UPS_PER_SWEEP`; returns how many.
   */
  async catchUp(projectId: string, repo: string): Promise<number> {
    const { codeHost, ledger } = this.deps;
    const [required, appId] = [await this.required.fromApp(repo), await this.required.appId()];
    if (appId === null) return 0;
    // Elsewhere only the PRs reviewed from the default branch can have such a check.
    const ours = ((await ledger.get(projectId))?.pullsFromMain ?? []).filter(
      (p) => p.repo.toLowerCase() === repo.toLowerCase(),
    );
    if (!required && ours.length === 0) return 0;
    const open = (await codeHost.listOpenPullRequestSummaries(repo))?.items ?? [];
    const names = REVIEWERS.map((role) => reviewCheckName(role, required));
    let done = 0;
    for (const { number: pullNumber, headSha, draft } of open) {
      if (done >= REVIEW_CATCH_UPS_PER_SWEEP) break;
      const commit = { repo, pullNumber, headSha, draft };
      if (!required && (draft || !ours.some((p) => samePull(p, commit)))) continue;
      try {
        const todo = await this.todoOn(projectId, commit, names, { required, appId });
        if (!todo) continue;
        done += 1;
        await this.catchUpPull(projectId, commit, todo);
      } catch (err) {
        logReview("open PR's review checks not caught up", commit, err);
      }
    }
    return done;
  }

  /** What the App's checks on an open PR's head ask for now; null: nothing, or a cap still holds. */
  private async todoOn(
    projectId: string,
    commit: ReviewedCommit & { draft: boolean },
    names: readonly string[],
    { required, appId }: { required: boolean; appId: string },
  ): Promise<CatchUp | null> {
    const listed = await this.deps.codeHost.listHeadChecks(commit.repo, commit.headSha, names);
    if (!listed.complete) return null;
    const own = listed.items.filter((c) => c.sourceId === appId);
    const state = await this.deps.ledger.get(projectId);
    const todo = catchUpOf(own, names, commit, state, required);
    const held = todo?.kind === "capped" && this.runs.capOn(state?.dispatches ?? [], commit);
    return held ? null : todo;
  }

  private async catchUpPull(
    projectId: string,
    commit: ReviewedCommit,
    todo: CatchUp,
  ): Promise<void> {
    const capped = todo.kind === "capped";
    const { repo, pullNumber } = commit;
    const pr = await this.deps.codeHost.getPullRequest(repo, pullNumber);
    // A newer commit has its own delivery, and the next sweep.
    if (!pr || pr.headSha !== commit.headSha) return;
    // With a verdict on record, the cap stopped the review after a description edit (AI-1519).
    const edited = capped && reviewedOn(await this.deps.ledger.get(projectId), commit);
    let outcome: string;
    if (edited) {
      const refusal = await this.runs.refusal(repo, pr);
      outcome = refusal ? KNOWN : await this.runs.start(projectId, repo, pr, AFTER_EDIT);
    } else if (await this.required.fromApp(repo)) {
      outcome = await this.update(projectId, repo, pr, capped || todo.mayStart);
    } else {
      outcome = await this.runs.update(projectId, repo, pullNumber);
    }
    // No attempt left, or nothing to start: the check stops saying a cap holds it.
    if (capped && outcome === KNOWN) await this.showBoth(projectId, commit);
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "open PR's review checks caught up",
        component: "review-dispatch",
        repo,
        pr: pullNumber,
        outcome,
      }),
    );
  }
}
