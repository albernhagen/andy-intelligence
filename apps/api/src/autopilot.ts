import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { AutopilotAction, AutopilotView } from "@andy/contracts";
import type { Autopilot } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Autopilot (AI-717, ADR-0247): a project's switch and log, and Undo of one action, for
 * Settings → Automation. The switch itself is `PATCH /api/projects/{id}` field `autopilot`. MCP
 * `list_autopilot_actions` and `undo_autopilot_action` are the same. Undo is owner only.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const ActionParams = ProjectParams.extend({ actionId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/) });

const view = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/autopilot",
  request: { params: ProjectParams },
  responses: {
    200: json(AutopilotView, "The switch, the last day's count and the log, newest first"),
    422: json(ErrorBody, "No such project"),
  },
});

const undo = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/autopilot/actions/{actionId}/undo",
  request: { params: ActionParams },
  responses: {
    200: json(AutopilotAction, "Undone: the item waits for Andy again"),
    403: json(ErrorBody, "Only the owner"),
    409: json(ErrorBody, "Already undone, or its PR merged"),
    422: json(ErrorBody, "No such action"),
    503: json(ErrorBody, "GitHub isn't connected"),
  },
});

export function registerAutopilotRoutes(app: OpenAPIHono<AuthEnv>, autopilot: Autopilot): void {
  app.openapi(view, async (c) => c.json(await autopilot.view(c.req.valid("param").projectId), 200));

  app.openapi(undo, async (c) => {
    const { projectId, actionId } = c.req.valid("param");
    return c.json(await autopilot.undo(projectId, actionId, actorOf(c.get("identity"))), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145); absent without config proposals. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.autopilot) registerAutopilotRoutes(app, s.autopilot);
};
