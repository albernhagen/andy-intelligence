import {
  DEPLOYMENT_LIMITS,
  Deployment,
  DeploymentStartReport,
  WorkTrackerError,
  type DeploymentStore,
  type Project,
  type ReleaseRequestStatus,
  type ReleaseRequestStore,
} from "@andy/contracts";
import {
  mayFinish,
  planStart,
  releaseRequestMismatch,
  releaseSource,
  reportingWorkflow,
  reportingWorkflowRef,
  runUrl,
  SAFE_REPO,
  SAFE_RUN_ID,
  type AutopilotTasks,
  type ReportingWorkflow,
} from "@andy/domain";
import { z } from "@hono/zod-openapi";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthEnv } from "./auth";
import type { ActionsClaims, ActionsTokenVerifier } from "./github/token";
import { RepoIndex } from "./github/webhooks";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import { PLATFORM_PROJECT_ID, type RouteModule } from "./services";

/**
 * Deployment reports from deploy and release workflows (AI-180: M6.4, AI-190: M6.11; ADR-0114).
 * The workflow proves who it is with its GitHub Actions OIDC token, like the run callbacks
 * (ADR-0019): only a registered, enabled project's `deploy.yml` or `release.yml` on `main` is
 * accepted, and every other caller gets 403 with nothing recorded. The token, not the body, says
 * which repo and workflow; the body adds what the token can't know (image digest, environment,
 * kind, url and request at the start; status and revision at the end). Who may report which kind:
 * `@andy/domain` `deployment-reports`. A release report that names a `request` must match the
 * promote or rollback the owner asked for (AI-199: M6.12, ADR-0160); its status follows the
 * deployment's.
 */

export const DEPLOYMENTS_PATH = "/deployments";
export const DEPLOYMENT_FINISH_PATH = "/deployments/:deploymentId/finish";
/** Verified reports per instance per minute (max 2 instances; ADR-0028). A deploy sends two. */
export const DEPLOYMENT_REPORT_RATE_LIMIT = 30;
/** Report bodies are a few fields; anything larger is refused before parsing. */
export const DEPLOYMENT_REPORT_MAX_BYTES = 1024;

/** The repo's own deploy workflow on `main`. */
export function deployWorkflowRef(repository: string): string {
  return reportingWorkflowRef(repository, "deploy");
}

/** The repo's own release workflow on `main` (promote and rollback). */
export function releaseWorkflowRef(repository: string): string {
  return reportingWorkflowRef(repository, "release");
}

const FinishBody = z.strictObject({
  status: z.enum(["succeeded", "failed"]),
  revision: Deployment.shape.revision.unwrap().unwrap().optional(),
});
const DeploymentId = Deployment.shape.id;
const GitSha = Deployment.shape.gitSha;

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "deployment-callback", ...fields }));
}

export interface DeploymentCallbackDeps {
  deployments: DeploymentStore;
  verify: ActionsTokenVerifier;
  /** The project a repo is registered to, or null (cached by the caller). */
  registeredProject: (repo: string) => Promise<Project | null>;
  /** Promote and rollback requests (AI-199); without it a release's `request` is kept unchecked. */
  releaseRequests?: ReleaseRequestStore;
  /**
   * After a finish is recorded (AI-188: M6.7): the verification run acts on a deploy to the
   * project's first environment. Never throws; the answer doesn't wait on its outcome's success.
   */
  onFinished?: (
    deployment: Deployment,
    project: Project,
    /** AI-867: the reporting workflow run (repo and id), from the verified token; null when absent. */
    run: { repo: string; runId: string } | null,
  ) => Promise<unknown>;
  now?: () => Date;
}

/** AI-867: the reporting workflow run, from the verified token; null when it names none. */
const reportingRun = (claims: ActionsClaims) =>
  claims.run_id ? { repo: claims.repository, runId: claims.run_id } : null;

/**
 * The reporting run's page (AI-659): a failed deploy's Needs-you box links it. Built from the
 * verified token's repository and run id; null when either isn't a plain name or number.
 */
export function reportingRunUrl(claims: ActionsClaims): string | null {
  const run = reportingRun(claims);
  if (!run || !SAFE_REPO.test(run.repo) || !SAFE_RUN_ID.test(run.runId)) return null;
  return runUrl(run.repo, run.runId);
}

type Caller = {
  project: Project;
  sha: string;
  workflow: ReportingWorkflow;
  claims: ActionsClaims;
};

export function registerDeploymentCallbacks(
  app: Hono<AuthEnv>,
  deps: DeploymentCallbackDeps,
): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(DEPLOYMENT_REPORT_RATE_LIMIT, 60_000, () =>
    now().getTime(),
  );

  /** The verified caller, or the status to answer: 401 bad token, 403 not a reporting workflow. */
  const authenticate = async (authorization: string | undefined): Promise<Caller | 401 | 403> => {
    const jwt = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    let claims: ActionsClaims;
    try {
      if (!jwt) throw new Error("no bearer token");
      claims = await deps.verify(jwt);
    } catch {
      log("WARNING", "deployment report token rejected");
      return 401;
    }
    const refuse = (reason: string) => {
      log("WARNING", "deployment report refused", {
        reason,
        repository: claims.repository,
        workflow_ref: claims.workflow_ref,
      });
      return 403 as const;
    };
    const workflow = reportingWorkflow(claims.repository, claims.workflow_ref);
    if (!workflow) return refuse("not the repo's deploy or release workflow on main");
    if (!claims.sha || !GitSha.safeParse(claims.sha).success)
      return refuse("token has no commit sha");
    const project = await deps.registeredProject(claims.repository);
    if (!project?.enabled) return refuse("repo is not registered to an enabled project");
    return { project, sha: claims.sha, workflow, claims };
  };

  /**
   * Moves a release request along with its deployment. Never fails the report (a deploy must not
   * fail on a bookkeeping write): a request already ended elsewhere, or a store error, is logged.
   */
  const followRequest = async (
    requestId: string,
    status: "started" | "succeeded" | "failed",
    from: ReleaseRequestStatus[],
    fields: { deploymentId?: string },
  ) => {
    if (!deps.releaseRequests) return;
    try {
      await deps.releaseRequests.update(
        requestId,
        { status, ...fields, updatedAt: now().toISOString() },
        from,
      );
      log("INFO", "release request updated", { request: requestId, status });
    } catch (err) {
      log("WARNING", "release request not updated", {
        request: requestId,
        status,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const limit = bodyLimit({
    maxSize: DEPLOYMENT_REPORT_MAX_BYTES,
    onError: (c) => c.json({ error: "request body too large" }, 413),
  });

  app.post(DEPLOYMENTS_PATH, limit, async (c) => {
    const caller = await authenticate(c.req.header("authorization"));
    if (caller === 401) return c.json({ error: "unauthenticated" }, 401);
    if (caller === 403) return c.json({ error: "forbidden" }, 403);
    // After verification, so unauthenticated floods can't use up the cap.
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    const body = DeploymentStartReport.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid request" }, 400);
    const plan = planStart(caller.workflow, body.data);
    if (!plan.ok) {
      log("WARNING", "deployment start refused", {
        reason: plan.reason,
        workflow: caller.workflow,
      });
      return c.json({ error: plan.reason }, 422);
    }
    // A release ships an earlier build: record that build's commit, found from a succeeded
    // deployment of the same digest (one bounded read). An unknown digest records nothing.
    let gitSha = caller.sha;
    // A release records its source's digest: a rollback reports Cloud Run's resolved one (AI-1277).
    let imageDigest = body.data.imageDigest;
    /** The release request this report claimed, and the status it had before. */
    let claimed: { id: string; from: ReleaseRequestStatus } | null = null;
    if (plan.workflow === "release") {
      const recent = await deps.deployments.list(
        caller.project.id,
        plan.sourceEnvironment,
        DEPLOYMENT_LIMITS.maxPage,
      );
      const source = releaseSource(
        recent,
        body.data.imageDigest,
        plan.kind === "rollback" ? body.data.revision : undefined,
      );
      if (!source) {
        log("WARNING", "deployment start refused", {
          reason: "no succeeded deployment of that digest",
          kind: plan.kind,
          environment: plan.sourceEnvironment,
        });
        return c.json({ error: "no succeeded deployment of that image digest" }, 422);
      }
      gitSha = source.gitSha;
      imageDigest = source.imageDigest;
      // A named request must be the owner's promote or rollback of this digest (ADR-0160). An
      // empty one is a run started by hand from the code host, recorded as before.
      if (body.data.request !== undefined && deps.releaseRequests) {
        const asked = await deps.releaseRequests.get(body.data.request);
        const mismatch = releaseRequestMismatch(asked, {
          projectId: caller.project.id,
          kind: plan.kind,
          environment: plan.environment,
          imageDigest: source.imageDigest,
        });
        if (mismatch) {
          log("WARNING", "deployment start refused", {
            reason: mismatch,
            request: body.data.request,
            kind: plan.kind,
          });
          return c.json({ error: mismatch }, 422);
        }
        // Claim it atomically before recording, so two start reports for one request (a re-run,
        // or two instances) can't both record a deployment: the second gets 422.
        try {
          await deps.releaseRequests.update(
            body.data.request,
            { status: "started", updatedAt: now().toISOString() },
            ["requested", "dispatched"],
          );
        } catch (err) {
          if (!(err instanceof WorkTrackerError && err.code === "conflict")) throw err;
          log("WARNING", "deployment start refused", {
            reason: "release request already matched",
            request: body.data.request,
          });
          return c.json({ error: "release request already matched" }, 422);
        }
        claimed = { id: body.data.request, from: asked!.status };
      }
    }
    let deployment: Deployment;
    try {
      const previous = await deps.deployments.latestGood(caller.project.id, plan.environment);
      deployment = await deps.deployments.record({
        projectId: caller.project.id,
        environment: plan.environment,
        imageDigest,
        gitSha,
        revision: null,
        kind: plan.kind,
        status: "started",
        startedAt: now().toISOString(),
        finishedAt: null,
        actor: "system",
        previousDeploymentId: previous?.id ?? null,
        url: body.data.url ?? null,
        request: body.data.request ?? null,
        runUrl: reportingRunUrl(caller.claims),
      });
    } catch (err) {
      // Release the claim so the workflow's retry can match the request again, then fail.
      if (claimed && deps.releaseRequests) {
        await deps.releaseRequests
          .update(claimed.id, { status: claimed.from, updatedAt: now().toISOString() }, ["started"])
          .catch((e: unknown) =>
            log("WARNING", "release request claim not released", {
              request: claimed?.id,
              error: e instanceof Error ? e.message : String(e),
            }),
          );
      }
      throw err;
    }
    log("INFO", "deployment started", {
      deploymentId: deployment.id,
      projectId: caller.project.id,
      environment: plan.environment,
      kind: plan.kind,
      gitSha,
      request: deployment.request,
      runId: caller.claims.run_id ?? null,
    });
    if (deployment.request) {
      await followRequest(deployment.request, "started", ["started"], {
        deploymentId: deployment.id,
      });
    }
    return c.json({ deploymentId: deployment.id }, 201);
  });

  app.post(DEPLOYMENT_FINISH_PATH, limit, async (c) => {
    const id = DeploymentId.safeParse(c.req.param("deploymentId"));
    if (!id.success) return c.json({ error: "not found" }, 404);
    const caller = await authenticate(c.req.header("authorization"));
    if (caller === 401) return c.json({ error: "unauthenticated" }, 401);
    if (caller === 403) return c.json({ error: "forbidden" }, 403);
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    const body = FinishBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid request" }, 400);
    const current = await deps.deployments.get(id.data);
    // A deploy finishes only its own project's deploy of its commit; a release only its project's
    // promote or rollback (domain `mayFinish`).
    if (
      !current ||
      !mayFinish(current, {
        workflow: caller.workflow,
        projectId: caller.project.id,
        sha: caller.sha,
      })
    ) {
      log("WARNING", "deployment finish refused", {
        deploymentId: id.data,
        gitSha: caller.sha,
        workflow: caller.workflow,
      });
      return c.json({ error: "not found" }, 404);
    }
    try {
      const done = await deps.deployments.finish(id.data, {
        status: body.data.status,
        finishedAt: now().toISOString(),
        ...(body.data.revision ? { revision: body.data.revision } : {}),
      });
      log("INFO", "deployment finished", { deploymentId: done.id, status: done.status });
      if (done.request && done.status !== "started") {
        // `dispatched` too: a claim that raced the run's bookkeeping must still end (ADR-0160).
        await followRequest(done.request, done.status, ["dispatched", "started"], {});
      }
      if (deps.onFinished) {
        await deps
          .onFinished(done, caller.project, reportingRun(caller.claims))
          .catch((err: unknown) =>
            log("WARNING", "deployment finish hook failed", {
              deploymentId: done.id,
              error: String(err),
            }),
          );
      }
      return c.json({ deploymentId: done.id, status: done.status }, 200);
    } catch (err) {
      if (err instanceof WorkTrackerError && err.code === "conflict") {
        return c.json({ error: "already finished" }, 409);
      }
      throw err;
    }
  });
}

/** Projects one platform deploy's Autopilot pass covers at most (ADR-0191). */
export const AUTOPILOT_DEPLOY_PROJECTS_MAX = 20;

/**
 * AI-718 (ADR-0258): a succeeded deploy may be what a failed task needed. A deploy of the platform
 * itself (it runs every project's tasks) passes over every enabled project, capped; any other
 * project's deploy, over that project. Never throws (each pass logs its own failure).
 */
export async function autopilotAfterDeploy(
  tasks: Pick<AutopilotTasks, "pass">,
  deployment: Pick<Deployment, "status" | "projectId" | "finishedAt">,
  project: Project,
  listProjects: () => Promise<Project[]> = () => Promise.resolve([]),
): Promise<void> {
  if (deployment.status !== "succeeded") return;
  const ids =
    project.id === PLATFORM_PROJECT_ID
      ? (await listProjects().catch(() => [project]))
          .filter((p) => p.enabled && p.autopilot)
          .map((p) => p.id)
          .slice(0, AUTOPILOT_DEPLOY_PROJECTS_MAX)
      : [project.id];
  const at = deployment.finishedAt ? new Date(deployment.finishedAt) : undefined;
  await Promise.all(ids.map((id) => tasks.pass(id, "deploy", at)));
}

/** Listed in `public-routes.ts` (AI-145): deploy and release workflows present an Actions OIDC token. */
export const publicRoutes: RouteModule = (app, s) => {
  const deployments = s.deps.deployments;
  if (!s.verifyActionsToken || !deployments) return;
  const repoIndex = new RepoIndex(s.deps.tracker, () => s.now().getTime());
  registerDeploymentCallbacks(app, {
    deployments,
    verify: s.verifyActionsToken,
    registeredProject: (repo) => repoIndex.projectFor(repo),
    ...(s.deps.releaseRequests ? { releaseRequests: s.deps.releaseRequests } : {}),
    now: s.now,
    ...(s.verification || s.autopilotTasks
      ? {
          onFinished: async (
            deployment: Deployment,
            project: Project,
            run: { repo: string; runId: string } | null,
          ) => {
            await s.verification?.deploymentFinished(deployment, project, run);
            if (s.autopilotTasks) {
              await autopilotAfterDeploy(s.autopilotTasks, deployment, project, () =>
                s.deps.tracker.listProjects(),
              );
            }
          },
        }
      : {}),
  });
};
