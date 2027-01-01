import type { Octokit } from "@octokit/core";

/**
 * The GitHub App installation's hourly API limit (AI-917). Every installation token the control
 * plane uses spends from one bucket per installation (5,000 calls an hour for a personal account),
 * shared with the build tasks' publish tokens. Once GitHub answers that the bucket is empty, every
 * further call fails until it resets, and each failed call can stretch GitHub's secondary limit.
 * So the code host records the reset time and refuses calls itself until then, without asking
 * GitHub: callers see one clear "rate limited until …" error, starts queue (`RunQueuedStarts`),
 * and Needs-you lists it under "Blocking all work" while it lasts.
 */

/** One call to GitHub, for the per-caller call count (`onCall`). */
export interface GitHubCall {
  /** `METHOD /route/{template}`, e.g. `GET /repos/{owner}/{repo}/pulls/{pull_number}`. */
  route: string;
  /** HTTP status; 0 when no answer came (network) or the call was refused here. */
  status: number;
  /** `x-ratelimit-remaining` of the answer, when it had one. */
  remaining: number | null;
  limit: number | null;
  /** True when the call was refused here because the limit is used up (GitHub wasn't called). */
  refused: boolean;
  /** Whether the call used the App's own key (JWT), which has a bucket of its own. */
  app: boolean;
  /** AI-1513: a hot read with no answer in memory, whose 200 answer was then kept. */
  coldRead?: boolean;
  /** AI-1513: a hot read asked with an ETag got under an earlier installation token. */
  oldToken?: boolean;
}

/** AI-1513: the reads a stored cache would hold: PR lists, PR files and check runs. */
const HOT_ROUTES = new Set([
  "GET /repos/{owner}/{repo}/pulls",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
  "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
]);

/** A call refused because GitHub's API limit is used up; shaped like GitHub's own 403. */
export class GitHubLimitedError extends Error {
  readonly status = 403;
  readonly response: { headers: Record<string, string> };
  constructor(readonly until: Date) {
    super(
      `API rate limit exceeded: GitHub's limit for the App is used up until ${until.toISOString()}`,
    );
    this.name = "GitHubLimitedError";
    this.response = {
      headers: {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.ceil(until.getTime() / 1000)),
      },
    };
  }
}

/** A refusal is never longer than this, whatever the headers say (a bad clock can't stop all work). */
export const MAX_LIMITED_MS = 61 * 60_000;
/** Without a reset time (a secondary limit with no `retry-after`), calls wait this long. */
export const DEFAULT_SECONDARY_WAIT_MS = 60_000;

type Headers = Record<string, unknown>;

const num = (v: unknown): number | null => {
  const n = Number(v);
  return v !== undefined && v !== null && v !== "" && Number.isFinite(n) ? n : null;
};

/** The time GitHub says calls may resume, from a limited answer's headers; null if not limited. */
export function limitedUntil(status: number, headers: Headers, now: number): number | null {
  const remaining = num(headers["x-ratelimit-remaining"]);
  const reset = num(headers["x-ratelimit-reset"]);
  const retryAfter = num(headers["retry-after"]);
  const resource =
    typeof headers["x-ratelimit-resource"] === "string" ? headers["x-ratelimit-resource"] : "core";
  // Search and other resources have buckets of their own: only `core` stops everything.
  if (resource !== "core") return null;
  let until: number | null = null;
  if (remaining === 0 && reset !== null && reset > 0) until = reset * 1000;
  if ((status === 403 || status === 429) && retryAfter !== null && retryAfter >= 0) {
    until = Math.max(until ?? 0, now + retryAfter * 1000);
  }
  if (until === null && (status === 403 || status === 429) && remaining === 0) {
    until = now + DEFAULT_SECONDARY_WAIT_MS;
  }
  if (until === null || until <= now) return null;
  return Math.min(until, now + MAX_LIMITED_MS);
}

/** The latest limit reading per installation, and when calls may resume. Per server instance. */
export class GitHubApiLimit {
  private readonly until = new Map<number, number>();
  private readonly latest = new Map<
    number,
    { remaining: number; limit: number; reset: number | null; at: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  /** Records an answer's headers (success or error). */
  observe(installationId: number, status: number, headers: Headers): void {
    const at = this.now();
    const remaining = num(headers["x-ratelimit-remaining"]);
    const limit = num(headers["x-ratelimit-limit"]);
    const resource = headers["x-ratelimit-resource"];
    if (remaining !== null && limit !== null && (resource === undefined || resource === "core")) {
      this.latest.set(installationId, {
        remaining,
        limit,
        reset: num(headers["x-ratelimit-reset"]),
        at,
      });
    }
    const until = limitedUntil(status, headers, at);
    if (until !== null)
      this.until.set(installationId, Math.max(until, this.until.get(installationId) ?? 0));
  }

  /** The error to throw instead of calling GitHub for this installation now, or null. */
  refusal(installationId: number): GitHubLimitedError | null {
    const until = this.until.get(installationId);
    if (until === undefined) return null;
    if (until <= this.now()) {
      this.until.delete(installationId);
      return null;
    }
    return new GitHubLimitedError(new Date(until));
  }

  /** When the last limited installation's calls may resume, or null when none is limited now. */
  limitedUntil(): Date | null {
    const at = this.now();
    let latest = 0;
    for (const [id, until] of this.until) {
      if (until <= at) this.until.delete(id);
      else latest = Math.max(latest, until);
    }
    return latest ? new Date(latest) : null;
  }

  /** The lowest share of the hour's calls left across installations (fresh in the last 10 min). */
  remaining(): { remaining: number; limit: number; resetsAt: string | null } | null {
    const at = this.now();
    let low: { remaining: number; limit: number; reset: number | null } | null = null;
    for (const r of this.latest.values()) {
      // Old, or from before GitHub's reset: the hour's calls are back.
      if (at - r.at > 10 * 60_000 || (r.reset !== null && at >= r.reset * 1000)) continue;
      if (!low || r.remaining / r.limit < low.remaining / low.limit) low = r;
    }
    return low
      ? {
          remaining: low.remaining,
          limit: low.limit,
          resetsAt: low.reset ? new Date(low.reset * 1000).toISOString() : null,
        }
      : null;
  }
}

/** Most answers kept for conditional reads (AI-917); the oldest goes first. */
export const MAX_ETAG_ENTRIES = 500;
/** Answers bigger than this aren't kept (a large listing would hold memory for little gain). */
const MAX_ETAG_BODY_CHARS = 128_000;

interface KeptAnswer {
  etag: string;
  status: number;
  url: string;
  headers: Record<string, unknown>;
  data: unknown;
  /** AI-1513: which installation token last got or confirmed this answer. Not the token. */
  tokenMark?: string | undefined;
}

/**
 * Conditional reads (AI-917): a GET answered before is asked again with its ETag, and GitHub's
 * "304 Not Modified" answer doesn't count against the App's hourly limit. Keyed per installation
 * and full URL (with its query), so one installation never sees another's answer. The kept body
 * is copied on each use, so a caller changing it can't change the next caller's.
 */
export class EtagCache {
  private readonly entries = new Map<string, KeptAnswer>();
  hits = 0;

  get(key: string): KeptAnswer | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    // Most recently used last, so the oldest unused goes first.
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit;
  }

  /**
   * False when the answer is too big (or can't be sized) and so isn't kept; the one it replaces
   * is dropped too, so its out-of-date ETag isn't sent, or counted, again.
   */
  set(key: string, answer: KeptAnswer): boolean {
    this.entries.delete(key);
    let size: number;
    try {
      size = JSON.stringify(answer.data ?? null).length;
    } catch {
      return false;
    }
    if (size > MAX_ETAG_BODY_CHARS) return false;
    if (this.entries.size >= MAX_ETAG_ENTRIES) {
      const oldest = this.entries.keys().next();
      if (!oldest.done) this.entries.delete(oldest.value);
    }
    this.entries.set(key, answer);
    return true;
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  get size(): number {
    return this.entries.size;
  }
}

export interface CallWatch {
  limit: GitHubApiLimit;
  etags: EtagCache;
  onCall?: (call: GitHubCall) => void;
}

const statusOf = (err: unknown): number => {
  const s = (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : 0;
};
const headersOf = (err: unknown): Record<string, unknown> =>
  (err as { response?: { headers?: Record<string, unknown> } } | null)?.response?.headers ?? {};

/** Keeps a 200 answer that has an ETag under `key`; true when kept, else drops the old one. */
function keep(
  etags: EtagCache,
  key: string | null,
  res: Omit<KeptAnswer, "etag">,
  tokenMark: string | undefined,
): boolean {
  const { status, url, headers } = res;
  const etag = headers.etag;
  if (!key || status !== 200) return false;
  if (typeof etag !== "string") {
    etags.delete(key);
    return false;
  }
  const data = structuredClone(res.data);
  return etags.set(key, { etag, status, url, headers, data, tokenMark });
}

/** AI-1513: true when the kept answer's ETag was got with another token than the one asking. */
const fromEarlierToken = (kept: KeptAnswer | undefined, tokenMark: string | undefined): boolean =>
  kept !== undefined && kept.tokenMark !== tokenMark;

/**
 * Wraps every request of `client` (AI-917): refuses it here while the installation's limit is
 * used up, asks GETs conditionally, records the limit headers of every answer, and reports each
 * call to `onCall` for the per-caller count. `installationId` null: the App's own JWT calls,
 * which have a bucket of their own, so they are only counted. `tokenMark` tells the client's
 * token from the next one (AI-1513), to count whether GitHub still honours an earlier token's ETag.
 */
export function watchCalls(
  client: Octokit,
  installationId: number | null,
  watch: CallWatch,
  tokenMark?: string,
): void {
  client.hook.wrap("request", async (request, options) => {
    const method = options.method.toUpperCase();
    const route = `${method} ${options.url}`;
    const app = installationId === null;
    const report = (
      status: number,
      headers: Record<string, unknown>,
      {
        refused = false,
        coldRead = false,
        oldToken = false,
      }: Partial<Pick<GitHubCall, "refused" | "coldRead" | "oldToken">> = {},
    ) =>
      watch.onCall?.({
        route,
        status,
        remaining: num(headers["x-ratelimit-remaining"]),
        limit: num(headers["x-ratelimit-limit"]),
        refused,
        app,
        coldRead,
        // Only an answer says whether the ETag held: a failed call tells nothing.
        oldToken: oldToken && (status === 200 || status === 304),
      });
    if (installationId !== null) {
      const refusal = watch.limit.refusal(installationId);
      if (refusal) {
        report(0, {}, { refused: true });
        throw refusal;
      }
    }
    const isGet = method === "GET" && installationId !== null;
    let key: string | null = null;
    let kept: KeptAnswer | undefined;
    if (isGet) {
      // The media type picks the body (JSON, diff, raw), so it is part of the key.
      const accept = options.headers.accept;
      key = `${installationId}:${accept}:${client.request.endpoint.parse(options).url}`;
      kept = watch.etags.get(key);
      // In place: the hooks inside this one (auth) were bound to this same options object.
      if (kept) options.headers = { ...options.headers, "if-none-match": kept.etag };
    }
    const hot = HOT_ROUTES.has(route);
    const oldToken = hot && fromEarlierToken(kept, tokenMark);
    try {
      const res = await request(options);
      if (installationId !== null) watch.limit.observe(installationId, res.status, res.headers);
      const held = keep(watch.etags, key, res, tokenMark);
      report(res.status, res.headers, { coldRead: hot && held && !kept, oldToken });
      return res;
    } catch (err) {
      const status = statusOf(err);
      const headers = headersOf(err);
      if (installationId !== null) watch.limit.observe(installationId, status, headers);
      report(status, headers, { oldToken });
      if (status === 304 && kept) {
        // Counted once per token: GitHub has now confirmed this answer to the current one.
        kept.tokenMark = tokenMark;
        watch.etags.hits += 1;
        return {
          status: kept.status,
          url: kept.url,
          headers: { ...kept.headers, ...headers },
          data: structuredClone(kept.data),
        } as Awaited<ReturnType<typeof request>>;
      }
      throw err;
    }
  });
}
