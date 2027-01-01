import { ReviewDispatchReport, type Project } from "@andy/contracts";
import { REVIEW_DISPATCH_WORKFLOW, type ReviewDispatches } from "@andy/domain";
import { PLATFORM_REPO } from "@andy/github";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthEnv } from "./auth";
import type { ActionsClaims, ActionsTokenVerifier } from "./github/token";
import { RepoIndex } from "./github/webhooks";
import { KeyedWindowLimiter } from "./mcp/rate-limit";
import { foreignSeverity } from "./review-findings";
import type { RouteModule } from "./services";

/**
 * AI-1433 (ADR-0715): the two calls a review run started from the default branch makes, each with
 * its GitHub Actions OIDC token. `GET` tells it which commit it reviews and what the last review
 * said; `POST` takes both results. The token proves the repo, the workflow file on `main`, that the
 * job runs the platform's shared workflow (AI-1521, ADR-0773) and the run; `ReviewDispatches` then
 * answers only the run started for that record, while it is open.
 */

export const REVIEW_DISPATCH_PATH = "/review/dispatch/:id";
/**
 * Verified calls per project, per instance, per minute (max 2 instances; ADR-0028): two or three
 * per review. Per project, so one managed repo's runs can't keep another's from answering.
 */
export const REVIEW_DISPATCH_RATE_LIMIT = 60;
/** Projects counted at once; only registered ones are. */
const RATE_LIMITED_PROJECTS = 200;
/**
 * Two reviews, which the script cuts to 40,000 characters, and at most 50 findings each (AI-1518),
 * all at up to 3 bytes a character, and their JSON escapes.
 */
const BODY_MAX_BYTES = 512 * 1024;
const RECORD_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The platform's shared workflow, whose jobs review every repo's PRs (ADR-0773). */
export const REVIEW_DISPATCH_RUN_REF = `${PLATFORM_REPO}/.github/workflows/review-dispatch-run.yml@refs/heads/main`;

/**
 * The run a token proves: `review-dispatch.yml` on `main`, dispatched, in its own repo, in a job of
 * the platform's shared workflow, so the job's steps are ours and not the repo's.
 */
export function reviewDispatchRun(claims: ActionsClaims): { repo: string; runId: string } | null {
  const ref = `${claims.repository}/.github/workflows/${REVIEW_DISPATCH_WORKFLOW}@refs/heads/main`;
  if (claims.job_workflow_ref !== REVIEW_DISPATCH_RUN_REF) return null;
  if (claims.workflow_ref !== ref || claims.event_name !== "workflow_dispatch") return null;
  return claims.run_id ? { repo: claims.repository, runId: claims.run_id } : null;
}

export interface ReviewDispatchRouteDeps {
  reviews: Pick<ReviewDispatches, "read" | "report">;
  verify: ActionsTokenVerifier;
  /** The project a repo is registered to, or null (cached by the caller). */
  registeredProject: (repo: string) => Promise<Project | null>;
  now?: () => Date;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "review-dispatch", ...fields }));
}

export function registerReviewDispatch(app: Hono<AuthEnv>, deps: ReviewDispatchRouteDeps): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new KeyedWindowLimiter(
    REVIEW_DISPATCH_RATE_LIMIT,
    60_000,
    RATE_LIMITED_PROJECTS,
    () => now().getTime(),
  );

  /** The verified run, its project and the record it names; or the refusal to send. */
  async function caller(c: Context<AuthEnv>) {
    const jwt = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    let claims: ActionsClaims;
    try {
      if (!jwt) throw new Error("no bearer token");
      claims = await deps.verify(jwt);
    } catch {
      log("WARNING", "actions token rejected");
      return c.json({ error: "unauthenticated" }, 401);
    }
    const run = reviewDispatchRun(claims);
    const project = run && (await deps.registeredProject(run.repo));
    const id = c.req.param("id") ?? "";
    if (!run || !project?.enabled || !RECORD_ID.test(id)) {
      const { repository, workflow_ref, job_workflow_ref } = claims;
      log("WARNING", "not a review run", { repository, workflow_ref, job_workflow_ref });
      return c.json({ error: "forbidden" }, 403);
    }
    // After verification, so floods from elsewhere can't use up the cap.
    if (!limiter.tryTake(project.id)) return c.json({ error: "rate limited" }, 429);
    return { ...run, projectId: project.id, id };
  }

  app.get(REVIEW_DISPATCH_PATH, async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const view = await deps.reviews.read(who.projectId, who.repo, who.id, who.runId);
    // The run can ask before its own id is saved; it asks again.
    if (view === "starting") return c.json({ error: "starting" }, 409);
    if (view === null) {
      log("WARNING", "review run matches no open review", who);
      return c.json({ error: "forbidden" }, 403);
    }
    return c.json(view, 200);
  });

  app.post(
    REVIEW_DISPATCH_PATH,
    bodyLimit({
      maxSize: BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "request body too large" }, 413),
    }),
    async (c) => {
      const who = await caller(c);
      if (who instanceof Response) return who;
      const body = ReviewDispatchReport.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid report" }, 400);
      // AI-1518: the check `POST /review/findings` makes; the run then sends its verdicts alone.
      if (body.data.results.some((r) => r.findings && foreignSeverity(r.role, r.findings))) {
        return c.json({ error: "a severity the reviewer doesn't use" }, 400);
      }
      if (!(await deps.reviews.report(who.projectId, who.repo, who.id, who.runId, body.data))) {
        log("WARNING", "review result refused: no open review for this run and commit", who);
        return c.json({ error: "forbidden" }, 403);
      }
      const verdicts = body.data.results.map((r) => `${r.role}: ${r.verdict}`);
      log("INFO", "review result kept", { ...who, headSha: body.data.headSha, verdicts });
      return c.json({ recorded: body.data.results.length }, 201);
    },
  );
}

/** Listed in `public-routes.ts` (AI-145): the review run presents an Actions OIDC token. */
export const publicRoutes: RouteModule = (app, s) => {
  if (!s.verifyActionsToken || !s.reviewDispatches) return;
  const repoIndex = new RepoIndex(s.deps.tracker, () => s.now().getTime());
  registerReviewDispatch(app, {
    reviews: s.reviewDispatches,
    verify: s.verifyActionsToken,
    registeredProject: (repo) => repoIndex.projectFor(repo),
    now: s.now,
  });
};
