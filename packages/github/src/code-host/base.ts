import {
  type CallWatch,
  EtagCache,
  GitHubApiLimit,
  type GitHubCall,
  watchCalls,
} from "../api-limit";
import { Repo, RepoName, type CheckConclusion } from "@andy/contracts";
import { createAppAuth } from "@octokit/auth-app";
import { Octokit } from "@octokit/core";

export interface GitHubAppCredentials {
  appId: string;
  /** App slug, for the git author name `<slug>[bot]`. */
  slug: string;
  /** PEM private key of the GitHub App (Secret Manager in prod; ADR-0043). */
  privateKey: string;
}

const CONCLUSIONS: readonly string[] = [
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "stale",
];

export const toConclusion = (c: string): CheckConclusion =>
  (CONCLUSIONS.includes(c) ? c : "other") as CheckConclusion;

/** Caps on the gate's reads (ADR-0028); a longer listing comes back `complete: false`. */
export const PER_PAGE = 100;
/** AI-574: how long a repo's installation ID is reused before it is looked up again. */
export const INSTALLATION_CACHE_MS = 5 * 60_000;
/** AI-574: how long a found repo (its default branch, visibility) is reused; "not found" never is. */
export const REPO_CACHE_MS = 60_000;
/** AI-574: at most this many entries per read cache; the oldest goes first. */
export const MAX_CACHE_ENTRIES = 500;
/** AI-574: GitHub's remaining quota is logged once it drops below this share of the limit. */
export const LOW_QUOTA_SHARE = 0.2;
/** AI-574: at most one low-quota log line per resource per this long. */
const QUOTA_LOG_EVERY_MS = 60_000;
export const FULL_SHA = /^[0-9a-f]{40}$/;

export function hostLog(
  severity: "INFO" | "WARNING",
  message: string,
  fields: Record<string, unknown>,
) {
  console.log(JSON.stringify({ severity, message, component: "github-code-host", ...fields }));
}

/** A small map with an expiry per entry and a size cap (oldest out first). */
export class TtlCache<V> {
  private readonly entries = new Map<string, { value: V; until: number }>();
  constructor(private readonly now: () => number) {}

  get(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (hit.until <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key: string, value: V, ttlMs: number): void {
    this.entries.delete(key);
    const oldest = this.entries.keys().next();
    if (this.entries.size >= MAX_CACHE_ENTRIES && !oldest.done) this.entries.delete(oldest.value);
    this.entries.set(key, { value, until: this.now() + ttlMs });
  }
}

/**
 * AI-448: the permissions only the settings reader and writer may carry (ADR-0173, R-AI-429);
 * the default installation token is minted without them.
 */
const SETTINGS_PERMISSIONS = ["administration", "issues", "security_events"];

export function grantedPermissions(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== "object") return null;
  const out: Record<string, string> = {};
  for (const [name, level] of Object.entries(raw)) {
    if (typeof level === "string") out[name] = level;
  }
  return out;
}

export type RepoClient = { octokit: Octokit; repo: { owner: string; repo: string } };
type GitHubRepo = { full_name: string; default_branch: string; private: boolean; html_url: string };

export const toRepo = (r: GitHubRepo) =>
  Repo.parse({
    fullName: r.full_name,
    defaultBranch: r.default_branch,
    private: r.private,
    url: r.html_url,
  });

/** Shared state and the installation clients every concern of GitHubCodeHost reads through. */
export class CodeHostBase {
  protected readonly octokit: Octokit;
  protected readonly request: { fetch?: typeof fetch; timeout: number };
  // AI-574: reads that are safe to reuse, so a burst of CI webhooks spends less of the quota.
  private readonly installations: TtlCache<number>;
  /** AI-448: each installation's granted permissions, refreshed with every installation read. */
  protected readonly grants = new Map<number, Record<string, string>>();
  protected readonly settingsWriteRefused: string | null;
  private readonly repos: TtlCache<Repo>;
  private readonly quotaLoggedAt = new Map<string, number>();
  private readonly calls: CallWatch;

  constructor(
    protected readonly credentials: GitHubAppCredentials,
    /** Test seam: a fetch stand-in. */
    fetchImpl?: typeof fetch,
    /** Test seam: the clock the read caches use. */
    protected readonly now: () => number = Date.now,
    /**
     * AI-917: the installation limit's state (shared per server, so a limit seen by one caller
     * stops the others) and the per-call report for the call count.
     */
    options: {
      limit?: GitHubApiLimit;
      onCall?: (call: GitHubCall) => void;
      /** AI-448: the platform files source repo (`owner/name`); `writeRepoSetting` refuses it. */
      settingsWriteRefused?: string;
    } = {},
  ) {
    this.settingsWriteRefused = options.settingsWriteRefused?.toLowerCase() ?? null;
    this.installations = new TtlCache(now);
    this.repos = new TtlCache(now);
    this.request = { ...(fetchImpl ? { fetch: fetchImpl } : {}), timeout: 10_000 };
    this.octokit = new Octokit({
      authStrategy: createAppAuth,
      auth: { appId: credentials.appId, privateKey: credentials.privateKey },
      request: this.request,
    });
    this.calls = {
      limit: options.limit ?? new GitHubApiLimit(now),
      etags: new EtagCache(),
      ...(options.onCall ? { onCall: options.onCall } : {}),
    };
    watchCalls(this.octokit, null, this.calls);
  }

  /** AI-917: when the App's installation limit lets calls resume, or null when it isn't used up. */
  rateLimitedUntil(): Date | null {
    return this.calls.limit.limitedUntil();
  }

  async getRepo(fullName: string): Promise<Repo | null> {
    const key = fullName.toLowerCase();
    const cached = this.repos.get(key);
    if (cached) return { ...cached };
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    const res = await this.notFoundAsNull(async () =>
      (await this.asInstallation(installationId)).request("GET /repos/{owner}/{repo}", {
        owner,
        repo,
      }),
    );
    if (!res) return null;
    const found = toRepo(res.data);
    this.repos.set(key, found, REPO_CACHE_MS);
    return { ...found };
  }

  /** An installation client and owner/repo; null when the App isn't installed. */
  protected async repoClient(
    fullName: string,
    scope: "default" | "settings" = "default",
  ): Promise<RepoClient | null> {
    const installationId = await this.installationFor(fullName);
    if (installationId === null) return null;
    const [owner, repo] = fullName.split("/") as [string, string];
    return { octokit: await this.asInstallation(installationId, scope), repo: { owner, repo } };
  }

  /**
   * The repo's installation ID. AI-574: reused for `INSTALLATION_CACHE_MS` (it was read before
   * every call); "not installed" is never kept, so a new install works at once.
   */
  protected async installationFor(fullName: string): Promise<number | null> {
    if (!RepoName.safeParse(fullName).success) return null;
    const key = fullName.toLowerCase();
    const cached = this.installations.get(key);
    if (cached !== undefined) return cached;
    const [owner, repo] = fullName.split("/") as [string, string];
    const res = await this.notFoundAsNull(() =>
      this.octokit.request("GET /repos/{owner}/{repo}/installation", { owner, repo }),
    );
    if (!res) return null;
    this.installations.set(key, res.data.id, INSTALLATION_CACHE_MS);
    const granted = grantedPermissions(res.data.permissions);
    if (granted) this.grants.set(res.data.id, granted);
    return res.data.id;
  }

  /**
   * An installation client. AI-448: the default token carries what the installation was granted
   * minus `SETTINGS_PERMISSIONS`; only `scope: "settings"` (the settings reader and writer) mints
   * one with the full grant. Never the hard-coded `APP_PERMISSIONS`: a grant Andy made by hand
   * (secrets, environments) stays on the default token.
   */
  protected async asInstallation(
    installationId: number,
    scope: "default" | "settings" = "default",
  ): Promise<Octokit> {
    const granted = this.grants.get(installationId);
    if (scope === "default" && !granted) {
      throw new Error(`the permissions granted to installation ${installationId} are unknown`);
    }
    const permissions =
      scope === "default" && granted
        ? Object.fromEntries(
            Object.entries(granted).filter(([name]) => !SETTINGS_PERMISSIONS.includes(name)),
          )
        : undefined;
    const { token, expiresAt } = (await this.octokit.auth({
      type: "installation",
      installationId,
      ...(permissions ? { permissions } : {}),
    })) as {
      token: string;
      expiresAt: string;
    };
    const client = new Octokit({ auth: token, request: this.request });
    client.hook.after("request", (res) => this.watchQuota(installationId, res.headers));
    // AI-917: refused here while the limit is used up; GETs asked with their ETag; counted.
    // AI-1513: the expiry time tells one token from the next without keeping the token.
    watchCalls(client, installationId, this.calls, expiresAt);
    return client;
  }

  /**
   * AI-574: logs GitHub's remaining quota once it drops below `LOW_QUOTA_SHARE` of the limit, at
   * most once a minute per installation and resource, so a busy hour shows before reads fail.
   */
  private watchQuota(installationId: number, headers: Record<string, unknown>): void {
    const remaining = Number(headers["x-ratelimit-remaining"]);
    const limit = Number(headers["x-ratelimit-limit"]);
    if (!Number.isFinite(remaining) || !Number.isFinite(limit) || limit <= 0) return;
    if (remaining >= limit * LOW_QUOTA_SHARE) return;
    const resource =
      typeof headers["x-ratelimit-resource"] === "string"
        ? headers["x-ratelimit-resource"]
        : "core";
    const key = `${installationId}:${resource}`;
    const at = this.now();
    const last = this.quotaLoggedAt.get(key);
    if (last !== undefined && at - last < QUOTA_LOG_EVERY_MS) return;
    this.quotaLoggedAt.set(key, at);
    const reset = Number(headers["x-ratelimit-reset"]);
    hostLog("WARNING", "GitHub API quota low", {
      installationId,
      resource,
      remaining,
      limit,
      resetsAt: Number.isFinite(reset) ? new Date(reset * 1000).toISOString() : null,
    });
  }

  protected async notFoundAsNull<T>(call: () => Promise<T>): Promise<T | null> {
    try {
      return await call();
    } catch (err) {
      if ((err as { status?: number }).status === 404) return null;
      throw err;
    }
  }
}
