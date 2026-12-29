import { WorkTrackerError, type Project, type RunExecutor } from "@andy/contracts";
import { AGENT_RUN_WORKFLOW, CLAUDE_EXECUTOR_REF, PLATFORM_REPO } from "@andy/github";
import { DomainError } from "@andy/domain";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { AuthEnv } from "../auth";
import { z } from "zod";
import { FixedWindowLimiter } from "../mcp/rate-limit";
import type { GitHubConnection } from "./connection";
import type { RouteModule } from "../services";
import { RepoIndex } from "./webhooks";

/**
 * Repo tokens for CI jobs (ADR-0043). A workflow proves who it is with its GitHub Actions
 * OIDC token (audience = this service's URL); only workflows in TOKEN_POLICY get a 1-hour
 * token with contents + pull requests write on their own repo. No secret is stored in GitHub.
 * The executor's rule is narrower (ADR-0063, ADR-0096): a registered project's caller running the
 * platform executor gets one token per build run in flight, for the workflow run it was
 * dispatched to; the body names the run (`{"runId": "..."}`). With `"workflows": true` (AI-1281,
 * ADR-0643) the run's change touches a workflow file: the token adds workflows write when the
 * installation has accepted it, and otherwise the answer says `workflows: false` with the
 * installation page, so publish holds the workflow files. A registered repo's system security
 * review gets one through the platform's reusable workflow (ADR-0197).
 */

export const TOKEN_PATH = "/github/token";
/** Tokens issued per instance per minute (max 2 instances; ADR-0028). */
export const TOKEN_RATE_LIMIT = 30;

export const ACTIONS_ISSUER = "https://token.actions.githubusercontent.com";

/** The OIDC claims we check. `workflow_ref` = "owner/repo/.github/workflows/x.yml@refs/heads/main". */
export interface ActionsClaims {
  repository: string;
  workflow_ref: string;
  /** The workflow the job runs in; a reusable workflow's own ref (agent run callbacks). */
  job_workflow_ref?: string | undefined;
  /** The workflow run's ID (agent run callbacks). */
  run_id?: string | undefined;
  /** The commit the workflow run is for (deployment callbacks, AI-180). */
  sha?: string | undefined;
  /** What started the run (`schedule`, `workflow_dispatch`, `push`, …). */
  event_name?: string | undefined;
}

export type ActionsTokenVerifier = (jwt: string) => Promise<ActionsClaims>;

/** A workflow that may get a repo token. `runGrant`: only through its build run's one grant. */
export interface TokenPolicyEntry {
  repository: string;
  workflow_ref: string;
  /** When set, the job's own workflow (a reusable one) must match too. */
  job_workflow_ref?: string;
  runGrant?: boolean;
}

/**
 * Fixed workflows that may get a repo token (this repo only): the system security review. Agent
 * tasks' publish jobs go through `executorEntry` (ADR-0096).
 */
export const TOKEN_POLICY: readonly TokenPolicyEntry[] = [
  {
    repository: "albernhagen/andy-intelligence",
    workflow_ref:
      "albernhagen/andy-intelligence/.github/workflows/system-security-review.yml@refs/heads/main",
  },
];

/** The project a repo is registered to, or null (case-insensitive; cached by the caller). */
export type RegisteredProject = (repo: string) => Promise<Project | null>;

/**
 * The executor rule (ADR-0096): the caller is `agent-run.yml` on `main` in its own repo, the job
 * runs the platform's `claude-executor.yml@refs/heads/main`, and the repo is registered to an
 * enabled project. Null when any part differs. The run grant then checks the run itself.
 */
export async function executorEntry(
  claims: ActionsClaims,
  registered: RegisteredProject,
): Promise<TokenPolicyEntry | null> {
  const callerRef = `${claims.repository}/.github/workflows/${AGENT_RUN_WORKFLOW}@refs/heads/main`;
  if (claims.job_workflow_ref !== CLAUDE_EXECUTOR_REF || claims.workflow_ref !== callerRef) {
    return null;
  }
  const project = await registered(claims.repository);
  if (!project?.enabled) return null;
  return { ...claims, job_workflow_ref: CLAUDE_EXECUTOR_REF, runGrant: true };
}

/** A managed repo's caller of the system security review (template, AI-491). */
export const SYSTEM_REVIEW_WORKFLOW = "system-security-review.yml";
/** The triggers the baseline caller has (weekly and by hand). */
export const SYSTEM_REVIEW_EVENTS: ReadonlySet<string> = new Set(["schedule", "workflow_dispatch"]);
/** The platform's reusable review workflow, whose `publish` job asks for the token. */
export const SYSTEM_REVIEW_RUN_REF = `${PLATFORM_REPO}/.github/workflows/system-security-review-run.yml@refs/heads/main`;

/**
 * The system review rule (ADR-0197): the caller is `system-security-review.yml` on `main` in its
 * own repo, the job runs the platform's `system-security-review-run.yml@refs/heads/main` (so the
 * job's steps are ours, not the repo's), and the repo is registered to an enabled project.
 */
export async function systemReviewEntry(
  claims: ActionsClaims,
  registered: RegisteredProject,
): Promise<TokenPolicyEntry | null> {
  const callerRef = `${claims.repository}/.github/workflows/${SYSTEM_REVIEW_WORKFLOW}@refs/heads/main`;
  if (claims.job_workflow_ref !== SYSTEM_REVIEW_RUN_REF || claims.workflow_ref !== callerRef) {
    return null;
  }
  // Only the caller's own triggers; a caller edited to run on push gets no token.
  if (!SYSTEM_REVIEW_EVENTS.has(claims.event_name ?? "")) return null;
  const project = await registered(claims.repository);
  if (!project?.enabled) return null;
  return { ...claims, job_workflow_ref: SYSTEM_REVIEW_RUN_REF };
}

/** Claims a build run's one push grant; throws DomainError when refused. */
export type RunGrant = (runId: string, caller: RunExecutor) => Promise<unknown>;

const RunGrantBody = z.strictObject({
  runId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
  workflows: z.boolean().optional(),
});

/** Verifies signature (GitHub's JWKS, cached by jose), issuer, audience and expiry. */
export function actionsTokenVerifier(
  audience: string,
  /** Test seam: a local key set instead of GitHub's. */
  jwks: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${ACTIONS_ISSUER}/.well-known/jwks`)),
): ActionsTokenVerifier {
  return async (jwt) => {
    const { payload } = await jwtVerify(jwt, jwks, { issuer: ACTIONS_ISSUER, audience });
    if (typeof payload.repository !== "string" || typeof payload.workflow_ref !== "string") {
      throw new Error("token lacks repository or workflow_ref");
    }
    const optional = (v: unknown) => (typeof v === "string" ? v : undefined);
    return {
      repository: payload.repository,
      workflow_ref: payload.workflow_ref,
      job_workflow_ref: optional(payload.job_workflow_ref),
      run_id: optional(payload.run_id),
      sha: optional(payload.sha),
      event_name: optional(payload.event_name),
    };
  };
}

export interface TokenDeps {
  connection: GitHubConnection;
  verify: ActionsTokenVerifier;
  policy?: readonly TokenPolicyEntry[];
  /** For `runGrant` entries; without it they get no token. */
  claimRunGrant?: RunGrant;
  /** Which project owns a repo; without it no agent task gets a token. */
  registeredProject?: RegisteredProject;
  now?: () => Date;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "github-token", ...fields }));
}

export function registerGitHubToken(app: Hono<AuthEnv>, deps: TokenDeps): void {
  const policy = deps.policy ?? TOKEN_POLICY;
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(TOKEN_RATE_LIMIT, 60_000, () => now().getTime());

  app.post(
    TOKEN_PATH,
    bodyLimit({ maxSize: 1024, onError: (c) => c.json({ error: "request body too large" }, 413) }),
    async (c) => {
      const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
      let claims: ActionsClaims;
      try {
        if (!match?.[1]) throw new Error("no bearer token");
        claims = await deps.verify(match[1]);
      } catch {
        log("WARNING", "actions token rejected");
        return c.json({ error: "unauthenticated" }, 401);
      }
      const entry =
        policy.find(
          (p) =>
            p.repository === claims.repository &&
            p.workflow_ref === claims.workflow_ref &&
            (p.job_workflow_ref === undefined || p.job_workflow_ref === claims.job_workflow_ref),
        ) ??
        (deps.registeredProject
          ? ((await executorEntry(claims, deps.registeredProject)) ??
            (await systemReviewEntry(claims, deps.registeredProject)))
          : null);
      if (!entry) {
        log("WARNING", "workflow not allowed a repo token", { ...claims });
        return c.json({ error: "forbidden" }, 403);
      }
      // After verification, so unauthenticated floods can't use up the cap.
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);

      let workflows = false;
      if (entry.runGrant) {
        const body = RunGrantBody.safeParse(await c.req.json().catch(() => null));
        if (!body.success || !deps.claimRunGrant || !claims.run_id || !claims.job_workflow_ref) {
          log("WARNING", "executor token request without a valid run", { ...claims });
          return c.json({ error: "forbidden" }, 403);
        }
        try {
          await deps.claimRunGrant(body.data.runId, {
            repo: claims.repository,
            ref: claims.job_workflow_ref,
            externalId: claims.run_id,
          });
        } catch (err) {
          if (!(err instanceof DomainError || err instanceof WorkTrackerError)) throw err;
          log("WARNING", "executor token refused", {
            ...claims,
            runId: body.data.runId,
            reason: err.message,
          });
          return c.json(
            { error: err.message },
            err instanceof DomainError ? 403 : err.code === "not_found" ? 404 : 409,
          );
        }
        workflows = body.data.workflows === true;
      }

      return issue(c, claims.repository, { ...claims }, workflows);
    },
  );

  async function issue(
    c: Context,
    repository: string,
    fields: Record<string, unknown>,
    workflows = false,
  ) {
    const host = await deps.connection.codeHost();
    if (!host) return c.json({ error: "GitHub is not connected" }, 503);
    if (!workflows) {
      const token = await host.issueRepoToken(repository);
      if (!token) return c.json({ error: "GitHub App is not installed on the repo" }, 403);
      log("INFO", "repo token issued", { ...fields, repository, expiresAt: token.expiresAt });
      return c.json(token, 200);
    }
    // AI-1281: workflows write only when the installation accepted it; a read that fails counts
    // as not accepted, so publish holds the workflow files rather than the push failing.
    const access = await host.appAccess(repository).catch(() => null);
    const granted = access?.workflows === true;
    const token = await host.issueRepoToken(repository, { workflows: granted });
    if (!token) return c.json({ error: "GitHub App is not installed on the repo" }, 403);
    log("INFO", "repo token issued", {
      ...fields,
      repository,
      expiresAt: token.expiresAt,
      workflows: granted,
    });
    return c.json(
      {
        ...token,
        workflows: granted,
        ...(access && !granted ? { acceptUrl: access.acceptUrl } : {}),
      },
      200,
    );
  }
}

/** Listed in `public-routes.ts` (AI-145): CI jobs present an Actions OIDC token. Needs the GitHub App. */
export const publicRoutes: RouteModule = (app, s) => {
  const { connection, verifyActionsToken } = s;
  if (!connection || !verifyActionsToken) return;
  const repoIndex = new RepoIndex(s.tracker, () => s.now().getTime());
  registerGitHubToken(app, {
    connection,
    verify: verifyActionsToken,
    claimRunGrant: (runId, caller) => s.runs.claimPushGrant(runId, caller),
    registeredProject: (repo) => repoIndex.projectFor(repo),
    now: s.now,
  });
};
