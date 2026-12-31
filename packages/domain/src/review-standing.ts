import type {
  CodeHost,
  CommitCheck,
  ReviewDispatch,
  ReviewDispatchLedger,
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

/**
 * AI-1519 (ADR-0759): where each review from the default branch stands on a commit, from the
 * control plane's own record: the verdict, then what overrides it (the owner's accepted label, or
 * findings moved to tickets). Every check of those reviews is posted here, so a label and a result
 * that arrive together can't leave the wrong one showing.
 */

/** One commit of a PR. */
export type ReviewedCommit = Pick<ReviewDispatch, "repo" | "pullNumber" | "headSha">;

export const samePull = (
  a: Pick<ReviewedCommit, "repo" | "pullNumber">,
  b: Pick<ReviewedCommit, "repo" | "pullNumber">,
) => a.pullNumber === b.pullNumber && a.repo.toLowerCase() === b.repo.toLowerCase();

export const sameCommit = (a: ReviewedCommit, b: ReviewedCommit) =>
  samePull(a, b) && a.headSha === b.headSha;

/** A reviewer's newest verdict on the commit; null before the first. */
export function verdictOn(
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
  role: ReviewerRole,
): ReviewDispatchVerdict | null {
  const found = state?.dispatches.findLast(
    (d) => sameCommit(d, commit) && d.results.some((r) => r.role === role),
  );
  return found?.results.find((r) => r.role === role)?.verdict ?? null;
}

export const overrideOn = (
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
): ReviewOverride | undefined => state?.overrides?.find((o) => sameCommit(o, commit));

/** Whether the owner's acceptance of this reviewer stands on the commit. */
export const acceptedOn = (
  state: ReviewDispatchState | null,
  commit: ReviewedCommit,
  role: ReviewerRole,
): boolean => overrideOn(state, commit)?.labels.some((l) => l.role === role && l.accepted) ?? false;

interface Standing {
  accepted: boolean;
  /** The tickets the failed adversarial verdict's findings moved to; empty when none did. */
  moved: string[];
  verdict: ReviewDispatchVerdict | null;
  running: boolean;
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
    moved: moved ? (overrideOn(state, commit)?.moved?.tickets ?? []) : [],
    verdict,
    running: state?.dispatches.some((d) => sameCommit(d, commit) && d.status === "open") ?? false,
  };
}

/** Times one change re-posts a check because the record moved meanwhile. */
const MAX_POSTS = 3;

/** What to say when nothing overrides the review: a check, or why a run gave no new verdict. */
export type ReviewNews = { check: CommitCheck } | { note: string; detailsUrl?: string };

export class ReviewChecks {
  constructor(
    private readonly ledger: Pick<ReviewDispatchLedger, "get" | "getReviews">,
    private readonly codeHost: Pick<CodeHost, "postCheck">,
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
      let at = standingOf(await this.ledger.get(projectId), commit, role);
      let said = news;
      for (let posts = 0; posts < MAX_POSTS; posts++) {
        const check = await this.checkOf(projectId, commit, role, at, said);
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
    role: ReviewerRole,
    at: Standing,
    news: ReviewNews | null,
  ): Promise<CommitCheck> {
    if (at.accepted) return reviewAccepted(role, await this.body(projectId, commit, role));
    if (at.moved.length > 0) {
      return reviewMoved(at.moved, await this.body(projectId, commit, role));
    }
    if (news && "check" in news) return news.check;
    if (at.verdict) {
      // A second review that gave no verdict leaves the first one's check as it was (AI-1519).
      const note = news ? { text: news.note, ...urlOf(news) } : undefined;
      const body = await this.body(projectId, commit, role);
      return reviewFinished(role, at.verdict, body, note);
    }
    if (news) return reviewStopped(role, news.note);
    return at.running
      ? reviewRunning(role, null)
      : reviewStopped(role, "No review of this commit gave a result. Push to try again.");
  }

  /** The stored text of the reviewer's verdict on this commit; "" when none is kept or read. */
  private async body(
    projectId: string,
    commit: ReviewedCommit,
    role: ReviewerRole,
  ): Promise<string> {
    const kept = await this.ledger
      .getReviews(projectId, commit.repo, commit.pullNumber)
      .catch((err: unknown) => (logReview("review text not read", commit, err), []));
    return kept.find((r) => r.role === role && r.headSha === commit.headSha)?.body ?? "";
  }
}

const urlOf = (news: { detailsUrl?: string }) =>
  news.detailsUrl ? { detailsUrl: news.detailsUrl } : {};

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
