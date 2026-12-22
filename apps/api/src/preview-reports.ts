import { PreviewDeployReport, type Project } from "@andy/contracts";
import { PreviewCheckReports, type PreviewReportOutcome } from "@andy/domain";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthEnv } from "./auth";
import { ConnectedCodeHost } from "./github/connection";
import type { ActionsClaims, ActionsTokenVerifier } from "./github/token";
import { RepoIndex } from "./github/webhooks";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import type { RouteModule } from "./services";

/**
 * Preview deploy reports (AI-879, ADR-0458): after a PR's preview deploys, the repo's own
 * `preview.yml` says so with its GitHub Actions OIDC token, and an agent PR gets one preview check
 * for that head. This is the one deployment report a pull request run may send: the PR's branch
 * can change the workflow, so the token proves only the repo and the PR number (its
 * `refs/pull/<n>/merge` ref), the body is untrusted, and `PreviewCheckReports` starts a check only
 * for an open, same-repo agent PR at the reported head, at most `PREVIEW_CHECKS_PER_HEAD` per head,
 * under the usual caps. It records nothing else.
 */

export const PREVIEW_REPORT_PATH = "/deployments/preview";
export const PREVIEW_WORKFLOW = "preview.yml";
/** Verified reports per instance per minute (max 2 instances; ADR-0028). One per preview deploy. */
export const PREVIEW_REPORT_RATE_LIMIT = 20;
/** Verified reports per PR per instance per minute, so one looping PR run can't use up the instance cap. */
export const PREVIEW_REPORT_PER_PR_LIMIT = 3;
/** PR limiters kept per instance; past this the oldest is dropped (each entry only lasts a minute). */
const PR_LIMITERS_KEPT = 500;
/** Report bodies are three fields; anything larger is refused before parsing. */
export const PREVIEW_REPORT_MAX_BYTES = 1024;

const PR_REF = /^refs\/pull\/([1-9][0-9]{0,9})\/merge$/;

/** The PR a token's `workflow_ref` names: the repo's own `preview.yml` on a PR's merge ref; or null. */
export function previewWorkflowPr(claims: ActionsClaims): number | null {
  if (claims.event_name !== "pull_request") return null;
  const prefix = `${claims.repository}/.github/workflows/${PREVIEW_WORKFLOW}@`;
  if (!claims.workflow_ref.startsWith(prefix)) return null;
  const match = PR_REF.exec(claims.workflow_ref.slice(prefix.length));
  return match ? Number(match[1]) : null;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "preview-report", ...fields }));
}

export interface PreviewReportDeps {
  verify: ActionsTokenVerifier;
  /** The project a repo is registered to, or null (cached by the caller). */
  registeredProject: (repo: string) => Promise<Project | null>;
  reports: Pick<PreviewCheckReports, "reported">;
  now?: () => Date;
}

export function registerPreviewReports(app: Hono<AuthEnv>, deps: PreviewReportDeps): void {
  const now = deps.now ?? (() => new Date());
  const clock = () => now().getTime();
  const limiter = new FixedWindowLimiter(PREVIEW_REPORT_RATE_LIMIT, 60_000, clock);
  const prLimiters = new Map<string, FixedWindowLimiter>();
  /** The caller's own PR cap first, so a refused flood doesn't count against other repos. */
  const tryTake = (repo: string, pr: number): boolean => {
    const key = `${repo.toLowerCase()}#${pr}`;
    let own = prLimiters.get(key);
    if (!own) {
      // Drop the oldest PR (Map keeps insertion order), never reset every PR's count at once.
      const oldest = prLimiters.size >= PR_LIMITERS_KEPT ? prLimiters.keys().next() : null;
      if (oldest && !oldest.done) prLimiters.delete(oldest.value);
      own = new FixedWindowLimiter(PREVIEW_REPORT_PER_PR_LIMIT, 60_000, clock);
      prLimiters.set(key, own);
    }
    return own.tryTake() && limiter.tryTake();
  };
  const limit = bodyLimit({
    maxSize: PREVIEW_REPORT_MAX_BYTES,
    onError: (c) => c.json({ error: "request body too large" }, 413),
  });

  /** The verified caller's project and PR, or the status to answer. */
  const authenticate = async (
    authorization: string | undefined,
  ): Promise<{ project: Project; pr: number; repo: string } | 401 | 403> => {
    const jwt = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    let claims: ActionsClaims;
    try {
      if (!jwt) throw new Error("no bearer token");
      claims = await deps.verify(jwt);
    } catch {
      log("WARNING", "preview report token rejected");
      return 401;
    }
    const pr = previewWorkflowPr(claims);
    const project = pr === null ? null : await deps.registeredProject(claims.repository);
    if (pr === null || !project?.enabled) {
      log("WARNING", "preview report refused", {
        repository: claims.repository,
        workflow_ref: claims.workflow_ref,
      });
      return 403;
    }
    return { project, pr, repo: claims.repository };
  };

  app.post(PREVIEW_REPORT_PATH, limit, async (c) => {
    const caller = await authenticate(c.req.header("authorization"));
    if (caller === 401) return c.json({ error: "unauthenticated" }, 401);
    if (caller === 403) return c.json({ error: "forbidden" }, 403);
    // After verification, so unauthenticated floods can't use up the cap.
    if (!tryTake(caller.repo, caller.pr)) return c.json({ error: "rate limited" }, 429);
    const body = PreviewDeployReport.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid request" }, 400);
    // The token's PR, not the body's: a run reports only its own PR's preview.
    if (body.data.pr !== caller.pr) return c.json({ error: "not this run's PR" }, 403);
    const out: PreviewReportOutcome = await deps.reports.reported(
      caller.project,
      caller.repo,
      body.data,
    );
    log("INFO", "preview reported", {
      projectId: caller.project.id,
      pr: caller.pr,
      headSha: body.data.headSha,
      outcome: out.outcome,
    });
    return c.json({ outcome: out.outcome }, 202);
  });
}

/** Listed in `public-routes.ts` (AI-145): `preview.yml` presents an Actions OIDC token. */
export const publicRoutes: RouteModule = (app, s) => {
  if (!s.verifyActionsToken || !s.connection) return;
  const repoIndex = new RepoIndex(s.deps.tracker, () => s.now().getTime());
  const reports = new PreviewCheckReports({
    tracker: s.tracker,
    runs: s.deps.runs,
    codeHost: new ConnectedCodeHost(s.connection),
    starts: s.runs,
    now: s.now,
  });
  registerPreviewReports(app, {
    verify: s.verifyActionsToken,
    registeredProject: (repo) => repoIndex.projectFor(repo),
    reports,
    now: s.now,
  });
};
