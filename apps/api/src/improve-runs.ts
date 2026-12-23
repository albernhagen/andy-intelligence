import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { ProjectImproveRuns } from "@andy/contracts";
import type { ImproveRunsPage } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { ProjectAccess } from "./project-access";
import type { RouteModule } from "./services";

/**
 * Improve runs under Insights (AI-1119): what each weekly Improve run read and chose, the evidence
 * for each problem and the PRs it opened. One project's (its project checked by the project-access
 * middleware) or every readable project's. MCP has the same read (`tools-improve-runs.ts`).
 */

const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const ErrorBody = z.object({ error: z.string() });

const routes = {
  all: createRoute({
    ...secured,
    method: "get",
    path: "/api/improve-runs",
    responses: {
      200: json(
        z.array(ProjectImproveRuns),
        "Every readable project's newest Improve runs, newest week first; `more`: older ones exist",
      ),
    },
  }),
  project: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/improve-runs",
    request: { params: z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) }) },
    responses: {
      200: json(
        ProjectImproveRuns,
        "The project's Improve runs, newest week first; `more`: older ones exist",
      ),
      404: json(ErrorBody, "No such project"),
    },
  }),
};

export function registerImproveRunRoutes(
  app: OpenAPIHono<AuthEnv>,
  page: ImproveRunsPage,
  access: ProjectAccess,
): void {
  app.openapi(routes.all, async (c) => {
    const actor = actorOf(c.get("identity"));
    return c.json(await page.all((projectId) => access.canRead(actor, projectId)), 200);
  });
  app.openapi(routes.project, async (c) =>
    c.json(await page.project(c.req.valid("param").projectId), 200),
  );
}

/** Listed in `api-routes.ts`; absent without the Improve run store. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.improveRunsPage) registerImproveRunRoutes(app, s.improveRunsPage, s.deps.projectAccess);
};
