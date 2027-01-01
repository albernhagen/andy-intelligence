import type { ReviewDispatch } from "@andy/contracts";

/** How many reviews the control plane starts from the default branch (ADR-0191: automatic spend). */

const HOUR_MS = 60 * 60 * 1000;
/** Starts per PR per hour, retries included (ADR-0191: automatic spend). */
export const REVIEW_STARTS_PER_PULL_HOUR = 6;
/** Starts per managed project per UTC day, retries included. */
export const REVIEW_STARTS_PER_DAY = 60;
/**
 * The same for the platform's own repo (AI-1520). Below `REVIEW_DISPATCHES_MAX`, so the kept
 * records always hold every start of the day and the count is right.
 */
export const PLATFORM_REVIEW_STARTS_PER_DAY = 150;

type Pull = Pick<ReviewDispatch, "repo" | "pullNumber">;
export const pullKey = (d: Pull) => `${d.repo.toLowerCase()}#${d.pullNumber}`;

/** The cap a new start of this PR's reviews would pass, or null. */
export function capReached(
  all: ReviewDispatch[],
  pull: Pull,
  now: Date,
  platformRepo: string | undefined,
): string | null {
  const perDay =
    pull.repo.toLowerCase() === platformRepo?.toLowerCase()
      ? PLATFORM_REVIEW_STARTS_PER_DAY
      : REVIEW_STARTS_PER_DAY;
  const at = now.getTime();
  const hour = all.filter(
    (d) => pullKey(d) === pullKey(pull) && at - Date.parse(d.createdAt) < HOUR_MS,
  ).length;
  if (hour >= REVIEW_STARTS_PER_PULL_HOUR) {
    return `This PR had ${hour} reviews started in the last hour, the most allowed. It starts by itself within 30 minutes after that.`;
  }
  const today = now.toISOString().slice(0, 10);
  const day = all.filter((d) => d.createdAt.startsWith(today)).length;
  return day >= perDay
    ? `This project had ${day} reviews started today, the most allowed. It starts by itself within 30 minutes after midnight UTC.`
    : null;
}
