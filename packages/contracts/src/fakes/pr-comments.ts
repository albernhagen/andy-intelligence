import type { Repo } from "../entities";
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
    { author: "control-app[bot]", body: comment },
  ]);
  return host.deferredPrs.push(number) > 0;
}
