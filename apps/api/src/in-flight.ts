import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { InFlightRun, InFlightView } from "@andy/contracts";
import type { InFlightViewReader, RunService } from "@andy/domain";
import type { AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/** The in-flight view (ADR-0080): the project's runs in flight and what they touch. Read-only. */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const inFlightRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/in-flight",
  request: { params: ProjectParams },
  responses: {
    200: json(z.array(InFlightRun), "Runs in flight, oldest first, with their touched files"),
    400: json(ErrorBody, "Invalid request"),
    404: json(ErrorBody, "Not found"),
  },
});

/** AI-902: Board → In flight: tasks, each in-review PR's state, and the Ready queue with why. */
const inFlightViewRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/in-flight/view",
  request: { params: ProjectParams },
  responses: {
    200: json(
      InFlightView,
      "Agent tasks in flight, in-review PRs with their state, the Ready queue",
    ),
    400: json(ErrorBody, "Invalid request"),
    404: json(ErrorBody, "Not found"),
  },
});

export function registerInFlightRoutes(
  app: OpenAPIHono<AuthEnv>,
  runs: RunService,
  view: InFlightViewReader | null,
): void {
  app.openapi(inFlightRoute, async (c) =>
    c.json(await runs.inFlight(c.req.valid("param").projectId), 200),
  );
  if (view) {
    app.openapi(inFlightViewRoute, async (c) =>
      c.json(await view.read(c.req.valid("param").projectId), 200),
    );
  }
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerInFlightRoutes(app, s.runs, s.inFlightView ?? null);
