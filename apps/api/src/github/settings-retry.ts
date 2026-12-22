import { SETTINGS_RETRY_ATTEMPTS_MAX, type Project, type WatchdogQueue } from "@andy/contracts";
import { projectForRepo, queueOpenPrProjectPass } from "@andy/domain";

/**
 * AI-966: what a platform settings apply does when GitHub refuses it. GitHub's API limit is a
 * dated wait, not Andy's task: the apply is queued again for just after the reset GitHub named,
 * with a margin that grows each try, and only a limit that outlasts every try reaches Needs-you.
 * A 401/403 that doesn't name the limit is the App's missing Administration permission: the
 * Needs-you note names it and where to accept it.
 */

function log(severity: "INFO" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "settings-rollout", ...fields }));
}

/** GitHub's words for its API limit (primary, secondary or abuse) in a refusal or an error. */
const RATE_LIMIT = /rate limit|abuse/i;

/** A settings answer that is GitHub's API limit (a 429, or a 403 naming it). */
export const limitedAnswer = (res: { status: number; data: unknown }) =>
  res.status === 429 || (res.status === 403 && RATE_LIMIT.test(JSON.stringify(res.data ?? "")));

/** An error GitHub's API limit caused (a 429, or a message naming the limit). */
export const limitedError = (err: unknown) =>
  (err as { status?: unknown } | null)?.status === 429 ||
  (err instanceof Error && RATE_LIMIT.test(err.message));

/** The first retry waits this long past GitHub's reset; each later one twice the last. */
const RETRY_MARGIN_MS = 60_000;
/** With no reset time known (a secondary limit), the wait before the margin. */
const RETRY_FALLBACK_MS = 15 * 60_000;

/** Where a rate-limited apply queues its next try. Without one, a limit goes on Needs-you. */
export interface SettingsRetry {
  queue: Pick<WatchdogQueue, "scheduleCheck"> | null;
  /** When GitHub's API limit for the App resets, from its answers; null when not limited. */
  limitedUntil: () => Date | null;
  now?: () => Date;
}

/**
 * Queues try `attempt + 1` of the project's settings apply for just after GitHub's API limit
 * resets: the reset GitHub named (or 15 minutes out when it named none), plus a margin that
 * doubles each try (1, 2, 4, 8 minutes). Returns when, or null when no try is left, no queue is
 * set, or the queue refused it (the caller flags Andy then). Never throws.
 */
export async function queueSettingsRetry(
  retry: SettingsRetry | null,
  projectId: string,
  attempt: number,
): Promise<string | null> {
  const queue = retry?.queue;
  if (!retry || !queue || attempt >= SETTINGS_RETRY_ATTEMPTS_MAX) return null;
  const now = (retry.now ?? (() => new Date()))().getTime();
  const reset = retry.limitedUntil()?.getTime() ?? 0;
  const base = reset > now ? reset : now + RETRY_FALLBACK_MS;
  const at = new Date(base + RETRY_MARGIN_MS * 2 ** (attempt - 1)).toISOString();
  try {
    await queue.scheduleCheck({ kind: "settings_retry", projectId, attempt: attempt + 1, at });
    log("INFO", "settings apply retry queued after GitHub's limit", { projectId, attempt, at });
    return at;
  } catch (err) {
    log("ERROR", "settings apply retry not queued", { projectId, attempt, error: String(err) });
    return null;
  }
}

/**
 * AI-995: an applied repo may have new required checks, and no PR event follows: queue one open
 * PR pass per project of the applied repos (on the retry's queue), so their open PRs are judged
 * again for merge and fix. A failure is logged (the hourly pass still comes). Returns `outcomes`
 * unchanged. Never throws.
 */
export async function rejudgeOpenPrs<T extends { repo: string; result: string }>(
  retry: SettingsRetry | null,
  projects: Project[],
  outcomes: T[],
): Promise<T[]> {
  const projectIds = outcomes
    .filter((o) => o.result === "applied")
    .flatMap((o) => projectForRepo(projects, o.repo)?.id ?? []);
  if (projectIds.length === 0 || !retry) return outcomes;
  const now = (retry.now ?? (() => new Date()))();
  await queueOpenPrProjectPass(retry.queue, projectIds, now);
  return outcomes;
}

type Failure = { repo: string; error: string; limited?: boolean };

/** A limited repo's row on the Needs-you ticket once no retry is left: the limit and the try. */
export const limitedRow = <F extends Failure>(f: F, attempt: number): F => ({
  ...f,
  error: `GitHub's API limit for the App, try ${attempt}: ${f.error}`,
});

/**
 * Failed repos to their next step. One GitHub's API limit stopped is retried (one queued retry
 * per project) with no ticket; the rest, and a limited one out of tries or with no queue, go to
 * `needsYou`, which answers each repo's ticket key.
 */
export async function retryOrFlag<F extends Failure>(
  failed: F[],
  attempt: number,
  projectOf: (repo: string) => string | null,
  retry: SettingsRetry | null,
  needsYou: (rows: F[]) => Promise<Map<string, string>>,
): Promise<(F & { ticket: string | null; retryAt?: string })[]> {
  const queued = new Map<string, string | null>();
  const retryAt = new Map<string, string>();
  for (const f of failed) {
    const projectId = f.limited ? projectOf(f.repo) : null;
    if (!projectId) continue;
    if (!queued.has(projectId))
      queued.set(projectId, await queueSettingsRetry(retry, projectId, attempt));
    const at = queued.get(projectId);
    if (at) retryAt.set(f.repo, at);
  }
  const tickets = await needsYou(
    failed.filter((f) => !retryAt.has(f.repo)).map((f) => (f.limited ? limitedRow(f, attempt) : f)),
  );
  return failed.map((f) => {
    const at = retryAt.get(f.repo);
    if (!at) return { ...f, ticket: tickets.get(f.repo) ?? null };
    const error = `${f.error}. GitHub's API limit for the App is used up: the App tries again at ${at}`;
    return { ...f, error, ticket: null, retryAt: at };
  });
}

/** Where Andy accepts a GitHub App's new permissions. */
const INSTALLATIONS_URL = "https://github.com/settings/installations";

/**
 * The settings Needs-you ticket's note: a refusal (401/403) that isn't GitHub's API limit is the
 * App's missing Administration permission, so the note names it and where to accept it.
 */
export function settingsNeedsYouNote(rows: Failure[]): string {
  const refused = rows.filter((r) => !r.limited && /HTTP 40[13]\b/.test(r.error));
  if (refused.length === 0)
    return "Repo settings couldn't be applied: the description lists each repo, why, and where to apply them again.";
  const repos = refused.map((r) => r.repo).join(", ");
  return `The GitHub App lacks the Administration permission on ${repos}: grant it (runbook docs/runbooks/github-app.md §8), then accept it at ${INSTALLATIONS_URL}. The description lists each repo and why.`;
}
