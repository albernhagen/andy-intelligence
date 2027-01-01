import type { PullRequest, Repo } from "../entities";
import { REVIEW_BOT_LOGIN, REVIEW_COMMENT_PAGES } from "../ports";

/** One PR comment the fake code host keeps (AI-831). */
export type FakeComment = { author: string; body: string };

/** The fake `reviewComment`: the newest review-bot comment starting with `marker`, its end. */
export function fakeReviewComment(
  comments: readonly FakeComment[] | undefined,
  marker: string,
  maxChars: number,
): string | null {
  const found = (comments ?? [])
    .slice(0, REVIEW_COMMENT_PAGES * 100)
    .filter((c) => c.author === REVIEW_BOT_LOGIN && c.body.startsWith(marker))
    .at(-1);
  return found ? found.body.slice(-maxChars) : null;
}

/** The control App's login in the fake's comments. */
const FAKE_APP = "control-app[bot]";

/** AI-1518: the fake `putAppComment`: replaces the App's newest comment with `marker`, or adds it. */
export function fakePutAppComment(
  host: { prComments: Map<number, FakeComment[]>; pullRequests: Map<number, unknown> },
  repo: Repo | null,
  number: number,
  marker: string,
  body: string,
): boolean {
  if (!body.startsWith(marker)) throw new Error("the comment doesn't start with its marker");
  if (!repo || !host.pullRequests.has(number)) return false;
  const comments = [...(host.prComments.get(number) ?? [])];
  const own = comments.findLastIndex((c) => c.author === FAKE_APP && c.body.startsWith(marker));
  comments.splice(own < 0 ? comments.length : own, own < 0 ? 0 : 1, { author: FAKE_APP, body });
  host.prComments.set(number, comments);
  return true;
}

/** AI-982: the fake `markReviewDeferred`: adds the App's comment and records the label. */
export function fakeMarkDeferred(
  host: {
    prComments: Map<number, FakeComment[]>;
    pullRequests: Map<number, unknown>;
    deferredPrs: number[];
    acceptDeferral: boolean;
  },
  repo: Repo | null,
  number: number,
  comment: string,
): boolean {
  if (!repo || !host.pullRequests.has(number) || !host.acceptDeferral) return false;
  host.prComments.set(number, [
    ...(host.prComments.get(number) ?? []),
    { author: FAKE_APP, body: comment },
  ]);
  return host.deferredPrs.push(number) > 0;
}

/** AI-1519: the fake `removeReviewLabels`: takes the labels off the stored pull request. */
export function fakeRemoveLabels(
  pullRequests: Map<number, { pullRequest: PullRequest }>,
  repo: Repo | null,
  number: number,
  labels: readonly string[],
): boolean {
  const pr = pullRequests.get(number)?.pullRequest;
  if (!repo || !pr) return false;
  pr.labels = (pr.labels ?? []).filter((l) => !labels.includes(l));
  return true;
}
