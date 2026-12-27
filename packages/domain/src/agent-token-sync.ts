import {
  AGENT_TOKEN_REPOS_MAX,
  type AgentTokenProblem,
  type AgentTokenRepoSync,
  type AgentTokenStored,
  type AgentTokenSyncState,
  type AgentTokenVersion,
  type AgentTokenWrite,
} from "@andy/contracts";

/**
 * Agent token sync (AI-565, ADR-0212): which managed repos get the stored Claude token written,
 * decided from the ledger and what the repo shows, never from the token. Pure: the API reads the
 * facts and writes; this decides.
 *
 * A repo is written when its record names an older version (once per repo per token change),
 * when a write failed (retried at most hourly), or when either secret is missing although the
 * record says it was written (Andy deleted it; also at most hourly).
 */

/** Between two tries at one repo when nothing changed (a failure or a missing secret). */
export const AGENT_TOKEN_RETRY_MS = 60 * 60 * 1000;
/** Repos written per run at most (ADR-0028); the rest wait for the next run, oldest first. */
export const AGENT_TOKEN_SYNC_MAX_REPOS = 25;

/** What one secret looks like on the repo. `no_environment`: the `agent` environment is absent. */
export type SecretPresence = "present" | "missing" | "no_environment" | "unknown";
export interface RepoSecretPresence {
  repo: SecretPresence;
  environment: SecretPresence;
}

export type AgentTokenDecision =
  | { action: "write"; reason: "new_version" | "retry" | "missing" | "restore_repo" }
  | { action: "skip"; reason: "in_sync" | "waiting" };

const key = (repo: string) => repo.toLowerCase();

export function recordFor(
  state: AgentTokenSyncState | null,
  repo: string,
): AgentTokenRepoSync | undefined {
  return state?.repos.find((r) => r.repo === key(repo));
}

/** Whether to write the stored `version` to a repo now. */
export function agentTokenDecision(
  version: AgentTokenVersion,
  record: AgentTokenRepoSync | undefined,
  presence: RepoSecretPresence,
  now: Date,
): AgentTokenDecision {
  if (!record || record.version !== version) return { action: "write", reason: "new_version" };
  const due = now.getTime() - Date.parse(record.at) >= AGENT_TOKEN_RETRY_MS;
  if (!record.written) return due ? { action: "write", reason: "retry" } : skipWaiting;
  // AI-1274: once the sync deleted the repo secret, its absence is the goal, not a gap. With no
  // token environment left (deleted since), nothing holds it: the repo secret is written again.
  if (record.repoRemoved && presence.environment === "no_environment") {
    return { action: "write", reason: "restore_repo" };
  }
  const repoGone = presence.repo === "missing" && !record.repoRemoved;
  if (repoGone || presence.environment === "missing") {
    return due ? { action: "write", reason: "missing" } : skipWaiting;
  }
  return { action: "skip", reason: "in_sync" };
}
const skipWaiting: AgentTokenDecision = { action: "skip", reason: "waiting" };

/**
 * Repos to look at this run: never recorded first, then the least recently checked (in sync or
 * not), at most the cap. Every run moves the ones it looks at to the back, so none starves.
 */
export function syncOrder(repos: readonly string[], state: AgentTokenSyncState | null): string[] {
  const at = (repo: string) => {
    const r = recordFor(state, repo);
    return r ? (r.checkedAt ?? r.at) : "";
  };
  return [...repos].sort((a, b) => at(a).localeCompare(at(b))).slice(0, AGENT_TOKEN_SYNC_MAX_REPOS);
}

/** Environments that must hold the token and list the App before the repo secret goes. */
export const REPO_SECRET_REMOVAL_ENVIRONMENTS = ["agent", "review"] as const;

/** What the removal check read from the repo (AI-1274). */
export interface RepoSecretRemovalFacts {
  presence: RepoSecretPresence & { environments: readonly string[] };
  /** Per environment: whether its protection rules list the control plane's App; null unread. */
  ruled: Record<(typeof REPO_SECRET_REMOVAL_ENVIRONMENTS)[number], boolean | null>;
  /** Jobs that read the token with no environment, per workflow file; null when unread or too many. */
  bareJobs: readonly string[] | null;
}

export type RepoSecretRemoval =
  | { remove: true }
  | {
      remove: false;
      reason:
        | "already_removed"
        | "not_written"
        | "no_repo_secret"
        | "environments"
        | "no_rule"
        | "workflows";
    };

/**
 * AI-1274 (ADR-0611): whether the sync may delete the repo-level token now. Only when this
 * version was written everywhere, the repo secret is there, `agent` and `review` both exist and
 * hold the token, both list the App as their protection rule, and no workflow job reads the
 * token without an environment. Any unread fact keeps the secret.
 */
export function repoSecretRemoval(
  version: AgentTokenVersion,
  record: AgentTokenRepoSync | undefined,
  facts: RepoSecretRemovalFacts,
): RepoSecretRemoval {
  const no = (reason: Extract<RepoSecretRemoval, { remove: false }>["reason"]) =>
    ({ remove: false, reason }) as const;
  if (record?.repoRemoved) return no("already_removed");
  if (!record || record.version !== version || !record.written) return no("not_written");
  if (facts.presence.repo !== "present") return no("no_repo_secret");
  const envs = facts.presence.environments;
  if (
    facts.presence.environment !== "present" ||
    !REPO_SECRET_REMOVAL_ENVIRONMENTS.every((e) => envs.includes(e))
  ) {
    return no("environments");
  }
  if (!REPO_SECRET_REMOVAL_ENVIRONMENTS.every((e) => facts.ruled[e] === true)) return no("no_rule");
  if (facts.bareJobs === null || facts.bareJobs.length > 0) return no("workflows");
  return { remove: true };
}

/** One write's outcome: the host's answer, or the error it threw (its message, no token). */
export type WriteOutcome = AgentTokenWrite | { result: "error"; message: string };

/** The record after writing `version` to a repo's targets (`repo` null: its secret was removed). */
export function syncRecord(
  repo: string,
  version: AgentTokenVersion,
  outcomes: { repo: WriteOutcome | null; environment: WriteOutcome | null },
  now: Date,
  repoRemoved = false,
): AgentTokenRepoSync {
  // GitHub answers 403 for a missing grant; any other refusal (404: renamed, deleted or no
  // longer installed) is an error with its status, never blamed on a permission.
  const problem = (o: WriteOutcome | null, refused: AgentTokenProblem): AgentTokenProblem | null =>
    o?.result === "refused"
      ? o.status === 403
        ? refused
        : "error"
      : o?.result === "error"
        ? "error"
        : null;
  const repoProblem = problem(outcomes.repo, "secrets_permission");
  const envProblem = problem(outcomes.environment, "environments_permission");
  const errorOf = (o: WriteOutcome | null) =>
    o?.result === "error"
      ? o.message
      : o?.result === "refused" && o.status !== 403
        ? `GitHub answered ${o.status}: the repo may be renamed, deleted or not installed`
        : null;
  return {
    repo: key(repo),
    version,
    at: now.toISOString(),
    checkedAt: now.toISOString(),
    written: repoProblem === null && envProblem === null,
    problem: repoProblem ?? envProblem,
    detail: (errorOf(outcomes.repo) ?? errorOf(outcomes.environment))?.slice(0, 300) ?? null,
    ...(repoRemoved ? { repoRemoved: true } : {}),
  };
}

/**
 * The ledger after a run: the token's state, the new records over the old ones, `checked` repos'
 * records marked as looked at now, and only repos that still belong to a project (most recently
 * tried first, capped).
 */
export function nextSyncState(
  previous: AgentTokenSyncState | null,
  token: AgentTokenStored,
  version: AgentTokenVersion | null,
  written: readonly AgentTokenRepoSync[],
  projectRepos: readonly string[],
  now: Date,
  checked: readonly string[] = [],
): AgentTokenSyncState {
  const keep = new Set(projectRepos.map(key));
  const byRepo = new Map((previous?.repos ?? []).map((r) => [r.repo, r]));
  for (const repo of checked) {
    const r = byRepo.get(key(repo));
    if (r) byRepo.set(r.repo, { ...r, checkedAt: now.toISOString() });
  }
  for (const r of written) byRepo.set(r.repo, r);
  const repos = [...byRepo.values()]
    .filter((r) => keep.has(r.repo))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, AGENT_TOKEN_REPOS_MAX);
  return { token, version, checkedAt: now.toISOString(), repos };
}

/** What the setup page knows about the token for one repo, read from the ledger only. */
export interface AgentTokenFact {
  /** `not_checked`: the sync hasn't run yet. */
  token: AgentTokenStored | "not_checked";
  /** The repo's last write's problem; null when it was written or never tried. */
  problem: AgentTokenProblem | null;
}

export function agentTokenFact(state: AgentTokenSyncState | null, repo: string): AgentTokenFact {
  if (!state) return { token: "not_checked", problem: null };
  return { token: state.token, problem: recordFor(state, repo)?.problem ?? null };
}
