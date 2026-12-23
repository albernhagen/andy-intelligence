import type { UpdateFailure, UpdateFailureCause } from "@andy/contracts";

/**
 * AI-1059: what an automatic platform files update does when its PR couldn't open. Like
 * `CAUSE_RULES` (AI-656), each cause declares its action: a cause that clears on its own
 * (GitHub's API limit, a red default branch) gets one retry after it should have cleared; any
 * other cause gets none. One retry per failure at most (ADR-0191): the retry queues no other.
 * The failure stays in the rollout row; it never opens a Needs-you ticket.
 */

export interface UpdateRetryRule {
  /** Whether the cause clears on its own, so one retry can help. */
  retry: boolean;
  /** The cause in the rollout row's note. */
  label: string;
}

export const UPDATE_RETRY_RULES: Record<UpdateFailureCause, UpdateRetryRule> = {
  rate_limit: { retry: true, label: "GitHub's API limit for the App" },
  red_main: { retry: true, label: "the repo's default branch is red" },
  other: { retry: false, label: "an error that doesn't clear on its own" },
};

/** With a red default branch, the retry waits this long: the time a fix usually takes to land. */
export const UPDATE_RETRY_RED_MAIN_WAIT_MS = 60 * 60_000;
/** The retry waits this long past GitHub's limit reset (or 15 minutes out with no reset known). */
export const UPDATE_RETRY_LIMIT_MARGIN_MS = 60_000;
export const UPDATE_RETRY_LIMIT_FALLBACK_MS = 15 * 60_000;

/**
 * When the one retry of a failed update runs: null when the cause doesn't clear on its own or
 * this was already the retry (`attempt` 2). `limitedUntil`: GitHub's limit reset, when known.
 */
export function updateRetryAt(
  cause: UpdateFailureCause,
  attempt: 1 | 2,
  now: Date,
  limitedUntil: Date | null,
): Date | null {
  if (attempt !== 1 || !UPDATE_RETRY_RULES[cause].retry) return null;
  const t = now.getTime();
  if (cause === "red_main") return new Date(t + UPDATE_RETRY_RED_MAIN_WAIT_MS);
  const reset = limitedUntil?.getTime() ?? 0;
  const base = reset > t ? reset : t + UPDATE_RETRY_LIMIT_FALLBACK_MS;
  return new Date(base + UPDATE_RETRY_LIMIT_MARGIN_MS);
}

/** The rollout row's words for a failed update: its cause, then the retry or why there is none. */
export function updateFailureNote(f: UpdateFailure): string {
  const why = `the update PR couldn't open: ${UPDATE_RETRY_RULES[f.cause].label}: ${f.error}`;
  if (f.retryAt) return `${why}; the App tries once more at ${f.retryAt}`;
  if (f.retried) return `${why}; the one retry failed too, so it isn't retried again`;
  if (UPDATE_RETRY_RULES[f.cause].retry) return `${why}; the retry couldn't be queued`;
  return `${why}; not retried`;
}
