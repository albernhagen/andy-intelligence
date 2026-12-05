import { z } from "zod";
import { Timestamp } from "./common";

/**
 * The agent token on managed repos (AI-565, ADR-0212). The control plane stores Andy's Claude
 * token once and writes it, sealed, as the repo secret review agents read and as the `agent`
 * environment's secret agent runs read. The token itself never appears in any entity here: only
 * which stored version was written where, and when.
 */

/** The secret name, the same on the repo and on the environment (runbook agent-environment.md). */
export const AGENT_TOKEN_SECRET = "CLAUDE_CODE_OAUTH_TOKEN";
/** The environment agent runs read their token from, deployment branches main only. */
export const AGENT_TOKEN_ENVIRONMENT = "agent";

/** Each target's secret, as a path under the repo for a metadata read (names only, no value). */
export const AGENT_TOKEN_SECRET_PATHS = {
  repo: `actions/secrets/${AGENT_TOKEN_SECRET}`,
  environment: `environments/${AGENT_TOKEN_ENVIRONMENT}/secrets/${AGENT_TOKEN_SECRET}`,
} as const;

/** Where a write lands: the repo's Actions secrets or the `agent` environment's. */
export const AgentTokenTarget = z.enum(["repo", "environment"]);
export type AgentTokenTarget = z.infer<typeof AgentTokenTarget>;

/** A stored token's version: the secret store numbers versions 1, 2, 3, … */
export const AgentTokenVersion = z.string().regex(/^[0-9]{1,12}$/);
export type AgentTokenVersion = z.infer<typeof AgentTokenVersion>;

/**
 * What one write answered. `refused`: the host said no (403: the App lacks the permission);
 * `no_environment`: the repo has no `agent` environment to hold the secret.
 */
export type AgentTokenWrite =
  { result: "written" } | { result: "refused"; status: number } | { result: "no_environment" };

/** A grant the App lacks, named so the setup step can link the runbook step that fixes it. */
export const AgentTokenProblem = z.enum(["secrets_permission", "environments_permission", "error"]);
export type AgentTokenProblem = z.infer<typeof AgentTokenProblem>;

/** Repos one ledger keeps; the longest-unwritten drop first (ADR-0028). */
export const AGENT_TOKEN_REPOS_MAX = 200;

/** The last write to one repo. */
export const AgentTokenRepoSync = z.object({
  /** `owner/name`, lower-cased. */
  repo: z.string().min(3).max(200),
  /** The stored version last written (or tried). */
  version: AgentTokenVersion,
  /** When it was last tried. */
  at: Timestamp,
  /** When a run last looked at it, written or not; runs look at the least recently checked first. */
  checkedAt: Timestamp.optional(),
  /** Both secrets written; else `problem` says why not. */
  written: z.boolean(),
  problem: AgentTokenProblem.nullable(),
  /** Short reason for `error` (never the token); null otherwise. */
  detail: z.string().max(300).nullable(),
});
export type AgentTokenRepoSync = z.infer<typeof AgentTokenRepoSync>;

/** Whether the control plane holds a token: `unreadable` when the read failed. */
export const AgentTokenStored = z.enum(["stored", "not_stored", "unreadable"]);
export type AgentTokenStored = z.infer<typeof AgentTokenStored>;

/** The sync's one record: the token's state at the last run and each repo's last write. */
export const AgentTokenSyncState = z.object({
  token: AgentTokenStored,
  /** The stored version the last run saw; null when none. */
  version: AgentTokenVersion.nullable(),
  checkedAt: Timestamp,
  repos: z.array(AgentTokenRepoSync).max(AGENT_TOKEN_REPOS_MAX),
});
export type AgentTokenSyncState = z.infer<typeof AgentTokenSyncState>;
