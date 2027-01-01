import type {
  CodeHost,
  CommitCheck,
  PullReviews,
  ReviewCheckReason,
  ReviewDispatch,
  ReviewDispatchLedger,
  ReviewDispatchReport,
  ReviewDispatchState,
  ReviewDispatchVerdict,
  ReviewOverride,
  ReviewerRole,
} from "@andy/contracts";
import {
  reviewAccepted,
  reviewFinished,
  reviewMoved,
  reviewRunning,
  reviewStopped,
} from "./review-dispatch-checks";
import { samePull } from "./review-pull-marks";

/**
 * AI-1519 (ADR-0759): where each review from the default branch stands on a commit, from the
 * control plane's own record: the verdict, then what overrides it (the owner's accepted label, or
 * findings moved to tickets). Every check of those reviews is posted here, so a label and a result
 * that arrive together can't leave the wrong one showing.
 */

/** One commit of a PR. */
export type ReviewedCommit = Pick<ReviewDispatch, "repo" | "pullNumber" | "headSha">;

export const sameCommit = (a: ReviewedCommit, b: ReviewedCommit) =>
  samePull(a, b) && a.headSha === b.headSha;

/**
 * The same commit, whichever PR it heads. Check runs belong to a commit, not a PR (AI-1520), so
 * what its checks say is read across every PR's records.
 */
export const sameHead = (a: ReviewedCommit, b: ReviewedCommit) =>
  a.headSha === b.headSha && a.repo.toLowerCase() === b.repo.toLowerCase();

/** The newest record with this reviewer's verdict on the commit. */
const verdictRecord = (
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
  role: ReviewerRole,
) =>
  state?.dispatches.findLast((d) => sameHead(d, commit) && d.results.some((r) => r.role === role));

/** A reviewer's newest verdict on the commit; null before the first. */
export function verdictOn(
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
  role: ReviewerRole,
): ReviewDispatchVerdict | null {
  const found = verdictRecord(state, commit, role);
  return found?.results.find((r) => r.role === role)?.verdict ?? null;
}

export const overrideOn = (
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
): ReviewOverride | undefined => state?.overrides?.find((o) => sameCommit(o, commit));

/** Whether the owner's acceptance of this reviewer stands on the commit, given on any PR. */
export const acceptedOn = (
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
  role: ReviewerRole,
): boolean =>
  state?.overrides?.some(
    (o) => sameHead(o, commit) && o.labels.some((l) => l.role === role && l.accepted),
  ) ?? false;

/**
 * The kept texts of the commit's reviews, the one to show first for each reviewer: the PR's own,
 * as another PR on the commit can have its own review, then the commit's, which stay when the
 * reviewed PR moves on (AI-1520).
 */
export async function textsOn(
  ledger: Pick<ReviewDispatchLedger, "getReviews">,
  projectId: string,
  { repo, pullNumber, headSha }: ReviewedCommit,
): Promise<PullReviews> {
  const [pulls, commits] = await Promise.all([
    ledger.getReviews(projectId, repo, pullNumber),
    ledger.getReviews(projectId, repo, headSha),
  ]);
  return [...pulls.filter((r) => r.headSha === headSha), ...commits];
}

/** Whose review texts go with the `dropped` records: PRs and commits no kept record is of. */
export function textsDropped(dropped: readonly ReviewedCommit[], kept: readonly ReviewedCommit[]) {
  return dropped.flatMap((d) => [
    ...(kept.some((k) => samePull(k, d)) ? [] : [{ repo: d.repo, of: d.pullNumber }]),
    ...(kept.some((k) => sameHead(k, d)) ? [] : [{ repo: d.repo, of: d.headSha }]),
  ]);
}

/** The reviewer read the commit and gave an answer. */
export const completed = (verdict: ReviewDispatchVerdict) =>
  verdict === "passed" || verdict === "failed";

/**
 * The verdicts a run's report leaves on its record. A second review of a commit keeps the first
 * one's verdict for a reviewer it didn't run, and for one that gave no result (AI-1519).
 */
export function resultsOf(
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
export function mayRepeat(state: ReviewDispatchState, commit: ReviewedCommit): boolean {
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

interface Standing {
  accepted: boolean;
  /** The tickets the failed adversarial verdict's findings moved to; empty when none did. */
  moved: string[];
  verdict: ReviewDispatchVerdict | null;
  running: boolean;
  /** The PR whose record holds the verdict, and so the review's text. */
  reviewedOn: number;
}

function standingOf(
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
  role: ReviewerRole,
): Standing {
  const verdict = verdictOn(state, commit, role);
  const moved = role === "adversarial" && verdict === "failed";
  return {
    accepted: acceptedOn(state, commit, role),
    moved: moved
      ? (state?.overrides?.find((o) => sameHead(o, commit) && o.moved)?.moved?.tickets ?? [])
      : [],
    verdict,
    running: state?.dispatches.some((d) => sameHead(d, commit) && d.status === "open") ?? false,
    reviewedOn: verdictRecord(state, commit, role)?.pullNumber ?? commit.pullNumber,
  };
}

/** Times one change re-posts a check because the record moved meanwhile. */
const MAX_POSTS = 3;

/** What to say when nothing overrides the review: a check, or why a run gave no new verdict. */
export type ReviewNews =
  | { check: (required: boolean) => CommitCheck }
  | { note: string; detailsUrl?: string; reason?: ReviewCheckReason };

export class ReviewChecks {
  constructor(
    private readonly ledger: Pick<ReviewDispatchLedger, "get" | "getReviews">,
    private readonly codeHost: Pick<CodeHost, "postCheck">,
    /** AI-1520: whether the repo's branch rules take both review checks from this App. */
    private readonly required: (repo: string) => Promise<boolean>,
  ) {}

  /**
   * Posts a reviewer's check on a commit: `news`, unless the record holds something stronger, or
   * just what the record says. Reads the record again after posting, and posts again when it
   * changed. Never throws: the record is what counts, and a check that can't be posted is logged.
   */
  async show(
    projectId: string,
    commit: ReviewedCommit,
    role: ReviewerRole,
    news: ReviewNews | null = null,
  ): Promise<void> {
    try {
      const required = await this.required(commit.repo);
      let at = standingOf(await this.ledger.get(projectId), commit, role);
      let said = news;
      for (let posts = 0; posts < MAX_POSTS; posts++) {
        const check = await this.checkOf(projectId, commit, { role, required }, at, said);
        await this.codeHost.postCheck(commit.repo, commit.headSha, check);
        const now = standingOf(await this.ledger.get(projectId), commit, role);
        if (JSON.stringify(now) === JSON.stringify(at)) return;
        at = now;
        said = null; // it was about the state before
      }
    } catch (err) {
      logReview("review check not posted", commit, err);
    }
  }

  private async checkOf(
    projectId: string,
    commit: ReviewedCommit,
    { role, required }: { role: ReviewerRole; required: boolean },
    at: Standing,
    news: ReviewNews | null,
  ): Promise<CommitCheck> {
    const reviewed = { ...commit, pullNumber: at.reviewedOn };
    if (at.accepted) {
      return reviewAccepted(role, required, await this.body(projectId, reviewed, role));
    }
    if (at.moved.length > 0) {
      return reviewMoved(at.moved, required, await this.body(projectId, reviewed, role));
    }
    if (news && "check" in news) return news.check(required);
    if (at.verdict) {
      // A second review that gave no verdict leaves the first one's check as it was (AI-1519).
      const note = news ? { text: news.note, ...urlOf(news), ...reasonOf(news) } : undefined;
      const body = await this.body(projectId, reviewed, role);
      return reviewFinished(role, required, at.verdict, body, note);
    }
    if (news) return reviewStopped(role, required, news.note, news.reason);
    return at.running
      ? reviewRunning(role, required, null)
      : reviewStopped(role, required, "No review of this commit gave a result. Push to try again.");
  }

  /** The stored text of the reviewer's verdict on this commit; "" when none is kept or read. */
  private async body(
    projectId: string,
    commit: ReviewedCommit,
    role: ReviewerRole,
  ): Promise<string> {
    const kept = await textsOn(this.ledger, projectId, commit).catch(
      (err: unknown) => (logReview("review text not read", commit, err), []),
    );
    return kept.find((r) => r.role === role)?.body ?? "";
  }
}

const urlOf = (news: { detailsUrl?: string }) =>
  news.detailsUrl ? { detailsUrl: news.detailsUrl } : {};
const reasonOf = (news: { reason?: ReviewCheckReason }) =>
  news.reason ? { reason: news.reason } : {};

export function logReview(
  message: string,
  about: ReviewedCommit & { id?: string },
  err: unknown,
): void {
  console.log(
    JSON.stringify({
      severity: "WARNING",
      message,
      component: "review-dispatch",
      repo: about.repo,
      pr: about.pullNumber,
      dispatchId: about.id,
      error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
    }),
  );
}
