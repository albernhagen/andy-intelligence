import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { StartTaskEvalsRequest, TaskEvalRun, TaskEvalsResponse } from "@andy/contracts";
import type { TaskEvalService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Task evals (AI-700, ADR-0245): the latest eval runs, and start one. Owner only (the service
 * checks `can`). MCP has the same read and start (`tools-task-evals.ts`).
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };

const routes = {
  list: createRoute({
    ...secured,
    method: "get",
    path: "/api/task-evals",
    responses: {
      200: json(
        TaskEvalsResponse,
        "The latest task eval runs, and the cases recorded from fixed failures, newest first",
      ),
      403: json(ErrorBody, "Only the owner"),
    },
  }),
  start: createRoute({
    ...secured,
    method: "post",
    path: "/api/task-evals",
    request: {
      body: { content: { "application/json": { schema: StartTaskEvalsRequest } }, required: true },
    },
    responses: {
      200: json(TaskEvalRun, "Started: the run, with its first case running"),
      400: json(ErrorBody, "Invalid request, or no usable case"),
      403: json(ErrorBody, "Only the owner"),
      409: json(ErrorBody, "A run is already in flight"),
      503: json(ErrorBody, "GitHub isn't connected"),
    },
  }),
};

export function registerTaskEvalRoutes(app: OpenAPIHono<AuthEnv>, evals: TaskEvalService): void {
  app.openapi(routes.list, async (c) => {
    const actor = actorOf(c.get("identity"));
    return c.json({ runs: await evals.list(actor), cases: await evals.listCases(actor) }, 200);
  });
  app.openapi(routes.start, async (c) =>
    c.json(await evals.start(actorOf(c.get("identity")), c.req.valid("json")), 200),
  );
}

/** Listed in `api-routes.ts`; absent without the task eval store. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.taskEvals) registerTaskEvalRoutes(app, s.taskEvals);
};
