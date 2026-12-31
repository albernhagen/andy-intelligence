/** A rule violation the caller caused; the API maps codes to HTTP statuses. */
export class DomainError extends Error {
  constructor(
    readonly code:
      | "invalid_transition"
      | "dor_not_met"
      | "forbidden"
      | "invalid_repo"
      | "repo_taken"
      | "invalid_step"
      | "not_refinable"
      | "not_buildable"
      | "run_limit"
      | "spend_cap"
      | "quota_reserve"
      | "paused"
      | "no_route"
      | "run_finished"
      | "executor_unavailable"
      | "dispatch_failed"
      | "cancel_failed"
      | "plan_not_decidable"
      | "not_promotable"
      | "invalid_reference"
      | "not_clearable"
      | "not_acceptable"
      | "brief_too_long"
      | "brief_pr_open"
      | "section_too_long"
      | "not_editable"
      | "code_host_unavailable"
      | "rate_limited"
      | "not_revertible"
      | "not_releasable"
      | "reservation_limit"
      | "invalid_field",
    message: string,
    readonly details: string[] = [],
  ) {
    super(message);
    this.name = "DomainError";
  }
}

/**
 * A start refused only because no agent task slot is free: the project's dial or the cap across
 * all projects (ADR-0079). Andy's own start queues instead of failing on it (AI-899, ADR-0298).
 */
export class SlotFull extends DomainError {
  constructor(message: string, details: string[] = []) {
    super("run_limit", message, details);
  }
}

/** An automatic build refused because the ticket used up its builds (`MAX_BUILD_RUNS_PER_TICKET`). */
export class BuildLimit extends DomainError {
  constructor(message: string, details: string[] = []) {
    super("run_limit", message, details);
  }
}

/**
 * An accept refused because its PR would fail the repo's context budget check (AI-900): the file
 * has no room for the rule. Autopilot rejects the proposal instead of retrying it (AI-1203).
 */
export class OverBudget extends DomainError {
  constructor(
    message: string,
    /** The file that has no room. */
    readonly path: string,
    /** The budget check's own words, e.g. "AGENTS.md would grow 33 words, …". */
    readonly failure: string,
  ) {
    super("not_acceptable", message);
  }
}

/** A build refused because the project's builds are off (AI-868 tells it from other refusals). */
export class BuildsOff extends DomainError {
  constructor(projectKey: string, details: string[] = []) {
    super("not_buildable", `builds are off for project ${projectKey}`, details);
  }
}

/**
 * A start refused because no route of its tier is usable (AI-868): `modelPin` when the ticket's
 * model pin is among the unusable routes, so its fix is on the ticket, not in the settings.
 */
export class NoRoute extends DomainError {
  constructor(
    code: "not_refinable" | "not_buildable",
    message: string,
    readonly modelPin: boolean,
  ) {
    super(code, message);
  }
}

/**
 * A start refused because GitHub's API limit for the App is used up (AI-917): every call to
 * GitHub fails until `until`. Andy's start queues instead and starts after the reset, as at a
 * full slot; auto-build skips the ticket without flagging it.
 */
export class GitHubLimited extends DomainError {
  constructor(
    readonly until: Date,
    message = `GitHub's API limit for the App is used up until ${until.toISOString().slice(11, 16)} UTC`,
  ) {
    super("rate_limited", message);
  }
}

/**
 * A live check's start stopped because GitHub failed for the moment while its evidence was read
 * (AI-1468): nothing is known to be missing, so the ticket stays where it is and the start is
 * tried again after `until`, as for the limit.
 */
export class GitHubUnanswered extends GitHubLimited {
  constructor(until: Date) {
    super(until, `GitHub didn't answer; try again after ${until.toISOString().slice(11, 16)} UTC`);
  }
}

/** Longest wait taken from a limited answer's headers (a bad clock can't stop work for long). */
const MAX_LIMIT_WAIT_MS = 61 * 60_000;
/** A 403/429 that says it is the limit but gives no time waits this long. */
const DEFAULT_LIMIT_WAIT_MS = 60_000;

/**
 * When calls may resume, if `err` is GitHub refusing for its API limit (AI-917): a 403 or 429
 * whose headers say the limit is used up (`x-ratelimit-remaining: 0`) or ask to wait
 * (`retry-after`, the secondary limit), or a message that says so. Null for any other error.
 */
export function gitHubLimitedUntil(err: unknown, now: Date): Date | null {
  if (err instanceof GitHubLimited) return err.until;
  if (typeof err !== "object" || err === null) return null;
  const { status, response, message } = err as {
    status?: unknown;
    response?: { headers?: Record<string, unknown> };
    message?: unknown;
  };
  const limitMessage =
    typeof message === "string" && /rate limit exceeded|secondary rate limit/i.test(message);
  if (status !== 403 && status !== 429 && !limitMessage) return null;
  const headers = response?.headers ?? {};
  const left = headers["x-ratelimit-remaining"];
  const remaining = typeof left === "string" || typeof left === "number" ? String(left) : "";
  const reset = Number(headers["x-ratelimit-reset"]);
  const retryAfter = Number(headers["retry-after"]);
  let until: number | null = null;
  if (remaining === "0" && Number.isFinite(reset) && reset > 0) until = reset * 1000;
  else if (headers["retry-after"] !== undefined && Number.isFinite(retryAfter) && retryAfter >= 0) {
    until = now.getTime() + retryAfter * 1000;
  } else if (remaining === "0" || limitMessage) until = now.getTime() + DEFAULT_LIMIT_WAIT_MS;
  if (until === null) return null;
  const at = Math.min(Math.max(until, now.getTime() + 1000), now.getTime() + MAX_LIMIT_WAIT_MS);
  return new Date(at);
}
