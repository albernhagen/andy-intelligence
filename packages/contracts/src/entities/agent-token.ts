import { z } from "zod";
import { Timestamp } from "./common";

/**
 * The agent token on managed repos (AI-565, ADR-0212). The control plane stores Andy's Claude
 * token once and writes it, sealed, as the repo secret and as the secret of each token
 * environment the repo has (`agent`, `review`, `preview-check`; AI-1268). The token itself never appears in any entity here: only
 * which stored version was written where, and when.
 */

/** The secret name, the same on the repo and on the environment (runbook agent-environment.md). */
export const AGENT_TOKEN_SECRET = "CLAUDE_CODE_OAUTH_TOKEN";
/** The environment agent runs read their token from, deployment branches main only. */
export const AGENT_TOKEN_ENVIRONMENT = "agent";

/**
 * AI-1268: the environment the review jobs read their token from (ADR-0608). Any branch may
 * deploy to it (reviews run on PR branches); the secrets check decides which runs get it.
 */
export const REVIEW_TOKEN_ENVIRONMENT = "review";
/** The environment preview checks read their token from (ADR-0386), when a repo has one. */
export const PREVIEW_TOKEN_ENVIRONMENT = "preview-check";
/**
 * AI-1299 (ADR-0636): the environment PR previews deploy from. It holds no token (not in
 * `AGENT_TOKEN_ENVIRONMENTS`); new-project setup creates it empty with the secrets check as its rule.
 */
export const PREVIEW_DEPLOY_ENVIRONMENT = "preview";
/** Every environment the sync writes the token to, when the repo has it (AI-1268). */
export const AGENT_TOKEN_ENVIRONMENTS = [
  AGENT_TOKEN_ENVIRONMENT,
  REVIEW_TOKEN_ENVIRONMENT,
  PREVIEW_TOKEN_ENVIRONMENT,
] as const;
export type AgentTokenEnvironment = (typeof AGENT_TOKEN_ENVIRONMENTS)[number];

/** An environment's own path, and its secret's, for a metadata read (names only, no value). */
export const environmentPath = (env: AgentTokenEnvironment) => `environments/${env}`;
export const environmentSecretPath = (env: AgentTokenEnvironment) =>
  `${environmentPath(env)}/secrets/${AGENT_TOKEN_SECRET}`;

/** Each target's secret, as a path under the repo for a metadata read (names only, no value). */
export const AGENT_TOKEN_SECRET_PATHS = {
  repo: `actions/secrets/${AGENT_TOKEN_SECRET}`,
  agent: environmentSecretPath(AGENT_TOKEN_ENVIRONMENT),
  review: environmentSecretPath(REVIEW_TOKEN_ENVIRONMENT),
  "preview-check": environmentSecretPath(PREVIEW_TOKEN_ENVIRONMENT),
} as const;

/** Where a write lands: the repo's Actions secrets or one of the token environments'. */
export const AgentTokenTarget = z.enum(["repo", ...AGENT_TOKEN_ENVIRONMENTS]);
export type AgentTokenTarget = z.infer<typeof AgentTokenTarget>;

/** What deleting the repo-level secret answered (AI-1274): `absent` when it was already gone. */
export type AgentTokenDelete =
  { result: "deleted" } | { result: "absent" } | { result: "refused"; status: number };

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
  /**
   * AI-1274 (ADR-0611): the sync deleted the repo-level secret once the token environments held
   * it; from then on only the environments are written and a missing repo secret is expected.
   */
  repoRemoved: z.boolean().optional(),
  /** When the sync last checked whether the repo secret may go (at most daily). */
  removalCheckedAt: Timestamp.optional(),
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
