import { DomainError } from "@andy/domain";

/**
 * GitHub refusing the App for its API limit (AI-571): a 403 or 429 whose headers say the limit is
 * used up (`x-ratelimit-remaining: 0`) or ask to wait (`retry-after`, the secondary limit). Every
 * GitHub read fails until it resets, so callers get that, with the reset time, instead of
 * "internal error".
 */
export function gitHubRateLimit(
  err: unknown,
  now: () => Date = () => new Date(),
): DomainError | null {
  if (typeof err !== "object" || err === null) return null;
  const { status, response } = err as {
    status?: unknown;
    response?: { headers?: Record<string, string | number | undefined> };
  };
  if (status !== 403 && status !== 429) return null;
  const headers = response?.headers ?? {};
  const remaining = headers["x-ratelimit-remaining"];
  const retryAfter = Number(headers["retry-after"]);
  const resetEpoch = Number(headers["x-ratelimit-reset"]);
  let resetAt: Date | null = null;
  if (String(remaining) === "0" && Number.isFinite(resetEpoch) && resetEpoch > 0) {
    resetAt = new Date(resetEpoch * 1000);
  } else if (Number.isFinite(retryAfter) && retryAfter >= 0) {
    resetAt = new Date(now().getTime() + retryAfter * 1000);
  } else if (String(remaining) !== "0") {
    return null;
  }
  console.log(
    JSON.stringify({
      severity: "WARNING",
      component: "github-rate-limit",
      message: "GitHub API limit used up",
      status,
      resetAt: resetAt?.toISOString() ?? null,
    }),
  );
  const when = resetAt ? `; it resets at ${resetAt.toISOString().slice(11, 16)} UTC` : "";
  return new DomainError(
    "rate_limited",
    `GitHub's API limit for the App is used up, so GitHub can't be read${when}. Try again then.`,
  );
}
