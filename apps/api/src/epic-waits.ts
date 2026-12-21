import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { EpicCardWaits } from "@andy/contracts";
import type { AuthEnv } from "./auth";
import { epicCardWaits } from "./mcp/epic-waits";
import type { RouteModule, Services } from "./services";

/**
 * What each ticket of an epic waits on and its merge queue place (AI-861), for the board's cards:
 * the same facts MCP `status` returns for one epic (AI-860), read once for every epic.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const epicWaitsRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/epic-waits",
  request: { params: ProjectParams },
  responses: {
    200: json(EpicCardWaits, "Each ticket of an epic that waits or is queued to merge"),
    400: json(ErrorBody, "Invalid request"),
    404: json(ErrorBody, "No such project"),
  },
});

export function registerEpicWaitRoutes(app: OpenAPIHono<AuthEnv>, s: Services): void {
  app.openapi(epicWaitsRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const project = await s.tracker.getProject(projectId);
    if (!project) return c.json({ error: `project ${projectId} not found` }, 404);
    const tickets = await s.tickets.list(projectId);
    return c.json({ waits: await epicCardWaits(s, project, tickets) }, 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerEpicWaitRoutes(app, s);
