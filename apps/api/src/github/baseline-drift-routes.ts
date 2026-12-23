import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { BaselineUpdateResult, OpenBaselineUpdate, ProjectBaselineStatus } from "@andy/contracts";
import { actorOf, type AuthEnv } from "../auth";
import type { RouteModule } from "../services";
import type { BaselineDriftService } from "./baseline-drift";
import { ErrorBody, json, ProjectParams } from "./route-schemas";

/** The Platform files settings' routes (AI-496): read a project's drift, open an update PR. */

const routes = {
  read: createRoute({
    security: [{ bearer: [] }],
    method: "get",
    path: "/api/projects/{projectId}/baseline",
    request: {
      params: ProjectParams,
      query: z.object({ refresh: z.enum(["true", "false"]).optional() }),
    },
    responses: {
      200: json(ProjectBaselineStatus, "Each repo's platform files version and out-of-date files"),
      400: json(ErrorBody, "Invalid request"),
      404: json(ErrorBody, "Not found"),
      503: json(ErrorBody, "GitHub couldn't be read"),
    },
  }),
  update: createRoute({
    security: [{ bearer: [] }],
    method: "post",
    path: "/api/projects/{projectId}/baseline/update",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: OpenBaselineUpdate } }, required: true },
    },
    responses: {
      200: json(BaselineUpdateResult, "The update PR"),
      400: json(ErrorBody, "Invalid request"),
      403: json(ErrorBody, "Owner only"),
      404: json(ErrorBody, "Not found"),
      409: json(ErrorBody, "Nothing to write, or an update for this version is open"),
      422: json(ErrorBody, "Not one of the project's repos"),
      503: json(ErrorBody, "GitHub couldn't be read"),
    },
  }),
};

export function registerBaselineDriftRoutes(
  app: OpenAPIHono<AuthEnv>,
  service: BaselineDriftService,
): void {
  app.openapi(routes.read, async (c) =>
    c.json(
      await service.read(c.req.valid("param").projectId, {
        refresh: c.req.valid("query").refresh === "true",
      }),
      200,
    ),
  );
  app.openapi(routes.update, async (c) =>
    c.json(
      await service.openUpdate(
        c.req.valid("param").projectId,
        c.req.valid("json").repo,
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerBaselineDriftRoutes(app, s.baselineDrift);
