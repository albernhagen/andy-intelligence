import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  FindingDecisionInput,
  ProjectSystemReviews,
  SystemReviewRun,
  SystemReviewRunNowResult,
  Ticket,
  WeeklyReviewType,
  WorkTrackerError,
  type WorkTracker,
} from "@andy/contracts";
import type {
  SystemReviewAlertsReader,
  SystemReviewsPage,
  WeeklyReviewService,
} from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { ProjectAccess } from "./project-access";
import type { RouteModule } from "./services";

/**
 * The Reviews page (AI-584, epic AI-580): each project's latest architecture, security, design and
 * product review from the system review record (ADR-0218), and Andy's decision on a finding (a
 * ticket in Ideas, or dismissed with a reason), and Run now for a weekly type (AI-591). Owner-only
 * writes (`can`). MCP has the same read, decision and Run now (`tools-system-reviews.ts`).
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const ProjectId = z.string().regex(/^[a-z][a-z0-9]{0,9}$/);
const RunId = SystemReviewRun.shape.id;
const FindingId = z.string().regex(/^[A-Za-z0-9._-]{1,60}$/);

export const SystemReviewDecisionResult = z.object({
  run: SystemReviewRun,
  /** The ticket the finding became; null when dismissed. */
  ticket: Ticket.nullable(),
});

const routes = {
  all: createRoute({
    ...secured,
    method: "get",
    path: "/api/system-reviews",
    responses: {
      200: json(z.array(ProjectSystemReviews), "Every readable project's review state, by type"),
    },
  }),
  project: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/system-reviews",
    request: { params: z.object({ projectId: ProjectId }) },
    responses: {
      200: json(ProjectSystemReviews, "The project's review state, by type"),
      404: json(ErrorBody, "No such project"),
    },
  }),
  decide: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/system-reviews/{runId}/findings/{findingId}/decision",
    request: {
      params: z.object({ projectId: ProjectId, runId: RunId, findingId: FindingId }),
      body: { content: { "application/json": { schema: FindingDecisionInput } }, required: true },
    },
    responses: {
      200: json(SystemReviewDecisionResult, "Decided: a ticket in Ideas, or dismissed"),
      400: json(ErrorBody, "Invalid request"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project, review or finding"),
      409: json(ErrorBody, "Already decided, or a newer review replaced this one"),
    },
  }),
  runNow: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/system-reviews/{type}/run",
    request: { params: z.object({ projectId: ProjectId, type: WeeklyReviewType }) },
    responses: {
      200: json(SystemReviewRunNowResult, "Started this week's review, or recorded it n/a"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project"),
      409: json(ErrorBody, "Off, paused, already running or already ran this week"),
    },
  }),
};

/** What Run now needs (AI-591): the weekly service, and the alerts read it refreshes. */
export interface RunNowDeps {
  weekly: WeeklyReviewService;
  tracker: Pick<WorkTracker, "getProject">;
  alerts: Pick<SystemReviewAlertsReader, "invalidate"> | null;
}

/** Run now (AI-591), shared by the route and MCP `run_system_review`. */
export async function runSystemReviewNow(
  deps: RunNowDeps,
  projectId: string,
  type: WeeklyReviewType,
  actor: Parameters<WeeklyReviewService["runNow"]>[2],
): Promise<SystemReviewRunNowResult> {
  const project = await deps.tracker.getProject(projectId);
  if (!project) throw new WorkTrackerError("not_found", `no project ${projectId}`);
  const result = await deps.weekly.runNow(project, type, actor);
  deps.alerts?.invalidate();
  return result;
}

export function registerSystemReviewRoutes(
  app: OpenAPIHono<AuthEnv>,
  page: SystemReviewsPage,
  access: ProjectAccess,
  alerts: Pick<SystemReviewAlertsReader, "invalidate"> | null = null,
): void {
  app.openapi(routes.all, async (c) => {
    const actor = actorOf(c.get("identity"));
    return c.json(await page.all((projectId) => access.canRead(actor, projectId)), 200);
  });
  app.openapi(routes.project, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(await page.project(projectId), 200);
  });
  app.openapi(routes.decide, async (c) => {
    const { projectId, runId, findingId } = c.req.valid("param");
    const decided = await page.decide(
      projectId,
      runId,
      findingId,
      c.req.valid("json"),
      actorOf(c.get("identity")),
    );
    alerts?.invalidate();
    return c.json(decided, 200);
  });
}

/** Run now (AI-591): registered whenever weekly reviews exist, with or without the page. */
export function registerRunNowRoute(app: OpenAPIHono<AuthEnv>, runNow: RunNowDeps): void {
  app.openapi(routes.runNow, async (c) => {
    const { projectId, type } = c.req.valid("param");
    return c.json(
      await runSystemReviewNow(runNow, projectId, type, actorOf(c.get("identity"))),
      200,
    );
  });
}

/** Listed in `api-routes.ts`; absent without the system review store. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.systemReviewsPage)
    registerSystemReviewRoutes(
      app,
      s.systemReviewsPage,
      s.deps.projectAccess,
      s.systemReviewAlerts,
    );
  if (s.weeklyReviews)
    registerRunNowRoute(app, {
      weekly: s.weeklyReviews,
      tracker: s.tracker,
      alerts: s.systemReviewAlerts,
    });
};
