import type {
  ChangedFile,
  CodeHost,
  Listing,
  OpenPullRequest,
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
import { logReview, sameCommit, type ReviewChecks, type ReviewedCommit } from "./review-standing";

/**
 * Open PRs one sweep of a repo posts checks on or starts reviews of, at most. A ready PR still
 * showing a draft's pass is never left over.
 */
export const REVIEW_CATCH_UPS_PER_SWEEP = 10;
/** What starting a review answers when the commit needs none. */
export const KNOWN = "skipped: this commit's reviews already started, or used all their attempts";
/** Posting nothing: the commit's checks say what another PR on it needs. */
const HELD = "skipped: another open PR on this commit decides its checks";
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
   * nothing reviews it. Check runs belong to the commit, which other PRs can share: nothing passes
   * or fails here over what another PR on it needs. Resolves to one line for the log.
   * `only`: a finished check stands on the commit, so just these reviewers get one, and no review
   * is started.
   */
  async update(
    projectId: string,
    repo: string,
    pr: PullRequest,
    only: readonly ReviewerRole[] | null = null,
  ): Promise<string> {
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
    // A review of this commit, for any PR, says more than any reason to skip one, and is reused.
    if (reviewedOn(await this.deps.ledger.get(projectId), commit)) {
      await this.showBoth(projectId, commit);
      return KNOWN;
    }
    const nothing = await this.unreviewed(projectId, repo, pr, { files, starts, only });
    if (nothing !== null) return nothing;
    const outcome = await this.runs.start(projectId, repo, pr);
    // Its checks may be missing, or still show a draft's pass.
    if (outcome === KNOWN) await this.showBoth(projectId, commit);
    return outcome;
  }

  /** Posts why no review of this commit starts now and resolves to the log line; null: one does. */
  private async unreviewed(
    projectId: string,
    repo: string,
    pr: PullRequest,
    {
      files,
      starts,
      only,
    }: { files: Listing<ChangedFile>; starts: boolean; only: readonly ReviewerRole[] | null },
  ): Promise<string | null> {
    const commit = { repo, pullNumber: pr.number, headSha: pr.headSha };
    const roles = only ?? REVIEWERS;
    if (pr.fromFork) {
      // A fork can point at any commit of the repo, so it never fails a ready PR's own checks.
      const theirs = (p: OpenPullRequest) => !p.fromFork && !p.draft;
      if ((await this.anotherOn(repo, pr, theirs)) === true) return HELD;
      const why =
        "The PR comes from a fork, whose code no review agent reads. Only the repo's owner can pass this check, with the labels `security-accepted` and `review-accepted`.";
      await this.fail(projectId, commit, roles, why);
      return "skipped: the PR comes from a fork";
    }
    const exempt = await this.exemption(repo, pr, files);
    if (exempt) {
      const { title, why, reason } = exempt;
      // A draft's pass would stand for a ready PR on the same commit too. An unread list: none.
      if (reason === "draft" && (await this.anotherOn(repo, pr, (p) => !p.draft)) !== false) {
        return HELD;
      }
      for (const role of roles) {
        const check = (required: boolean) => reviewExempt(role, required, title, why, reason);
        await this.checks.show(projectId, commit, role, { check });
      }
      return `skipped: ${title}`;
    }
    if (!starts) {
      const why =
        "The review can't be started: the repo is private, or its `main` has no review workflow (`review-dispatch.yml`). Push again once that is fixed.";
      await this.fail(projectId, commit, roles, why);
      return "skipped: the repo is private, or its main has no review workflow";
    }
    if (only) {
      const why =
        "No record of this review is kept, and the other review of this commit is finished. Push to try again.";
      await this.fail(projectId, commit, only, why);
      return "skipped: this commit has a finished review check";
    }
    return null;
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

  /**
   * Whether another open PR into the default branch has the same head and matches; null: the list
   * couldn't be read in full, and none of what was read does.
   */
  private async anotherOn(
    repo: string,
    pr: Pick<PullRequest, "number" | "headSha">,
    matches: (other: OpenPullRequest) => boolean,
  ): Promise<boolean | null> {
    const open = await this.deps.codeHost.listOpenPullRequestSummaries(repo);
    const found = open?.items.some(
      (p) => p.number !== pr.number && p.headSha === pr.headSha && matches(p),
    );
    if (found) return true;
    return open?.complete ? false : null;
  }

  /** Both reviewers' checks on a commit, as the record has them. */
  private async showBoth(projectId: string, commit: ReviewedCommit): Promise<void> {
    for (const role of REVIEWERS) await this.checks.show(projectId, commit, role);
  }

  /** A failing check for each of `roles` that the record holds nothing stronger for. */
  private async fail(
    projectId: string,
    commit: ReviewedCommit,
    roles: readonly ReviewerRole[],
    note: string,
  ): Promise<void> {
    for (const role of roles) await this.checks.show(projectId, commit, role, { note });
  }

  /**
   * AI-1520: one sweep of a repo's open PRs, by the App's own checks on their heads. Starts the
   * reviews a cap stopped, once it allows them. Where the branch rules name the App it also gives
   * every head without finished checks its review or its reason: the rules just changed, or a
   * delivery or a post was lost. At most `REVIEW_CATCH_UPS_PER_SWEEP`, and every draft's pass on
   * a ready PR; returns how many.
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
      const commit = { repo, pullNumber, headSha, draft };
      if (!required && (draft || !ours.some((p) => samePull(p, commit)))) continue;
      try {
        const full = done >= REVIEW_CATCH_UPS_PER_SWEEP;
        const todo = await this.todoOn(projectId, commit, names, { required, appId, full });
        if (!todo) continue;
        done += 1;
        await this.catchUpPull(projectId, commit, todo);
      } catch (err) {
        logReview("open PR's review checks not caught up", commit, err);
      }
    }
    return done;
  }

  /**
   * What the App's checks on an open PR's head ask for now; null: nothing, a cap still holds, or
   * the sweep is `full` and this can wait.
   */
  private async todoOn(
    projectId: string,
    commit: ReviewedCommit & { draft: boolean },
    names: readonly string[],
    { required, appId, full }: { required: boolean; appId: string; full: boolean },
  ): Promise<CatchUp | null> {
    const listed = await this.deps.codeHost.listHeadChecks(commit.repo, commit.headSha, names);
    if (!listed.complete) return null;
    const own = listed.items.filter((c) => c.sourceId === appId);
    const state = await this.deps.ledger.get(projectId);
    const todo = catchUpOf(own, names, commit, state, required);
    if (full && !(todo?.kind === "post" && todo.readied)) return null;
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
    const state = capped ? await this.deps.ledger.get(projectId) : null;
    const edited = capped && reviewedOn(state, commit);
    // That was another PR's review of this commit: its turn starts it again.
    if (edited && !state?.dispatches.some((d) => sameCommit(d, commit))) return;
    let outcome: string;
    if (edited) {
      const refusal = await this.runs.refusal(repo, pr);
      outcome = refusal ? KNOWN : await this.runs.start(projectId, repo, pr, AFTER_EDIT);
    } else if (await this.required.fromApp(repo)) {
      outcome = await this.update(projectId, repo, pr, todo.kind === "post" ? todo.only : null);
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
