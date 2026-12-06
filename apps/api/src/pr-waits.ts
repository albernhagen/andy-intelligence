import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { PrWaits } from "@andy/contracts";
import type { PrWaitReader } from "@andy/domain";
import type { AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * What each in-review PR waits on (AI-549): checks running or failed, a review finding, a sync,
 * Andy's merge. The board reads it apart from its own cached read, since session PRs are judged
 * on the code host (capped and cached in `PrWaitReader`).
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const prWaitsRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/pr-waits",
  request: { params: ProjectParams },
  responses: {
    200: json(PrWaits, "Each Ready-for-review ticket's open PR and what it waits on"),
    400: json(ErrorBody, "Invalid request"),
  },
});

export function registerPrWaitRoutes(app: OpenAPIHono<AuthEnv>, waits: PrWaitReader): void {
  app.openapi(prWaitsRoute, async (c) =>
    c.json(await waits.read(c.req.valid("param").projectId), 200),
  );
}

/** Listed in `api-routes.ts` (AI-145). Absent without the reader. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.prWaits) registerPrWaitRoutes(app, s.prWaits);
};
