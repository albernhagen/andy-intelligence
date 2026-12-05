import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { AutoPlanSweepResult } from "@andy/contracts";
import { requireCan, type AutoPlan } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Auto-plan sweep (AI-546, ADR-0209): looks at one project's current milestones and starts the
 * drafts that are due (a milestone's epics, an epic's tickets), within the daily cap. The web
 * calls it after each approval (plan, milestone, breakdown, interview accept) and when the inbox
 * or roadmap opens, and waits for it in the background: the request holds the instance's CPU
 * while a draft starts (Cloud Run throttles work after a response). MCP `run_auto_plan` is the
 * same. Owner only; the starts themselves run as `system`. Off or paused: nothing is read.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const sweep = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/auto-plan",
  request: { params: ProjectParams },
  responses: {
    200: json(
      AutoPlanSweepResult,
      "What the sweep started, what was refused and what the cap held",
    ),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
  },
});

export function registerAutoPlanRoutes(app: OpenAPIHono<AuthEnv>, autoPlan: AutoPlan): void {
  app.openapi(sweep, async (c) => {
    const { projectId } = c.req.valid("param");
    requireCan(actorOf(c.get("identity")), "start_run", projectId);
    return c.json(await autoPlan.sweep(projectId), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145); absent without milestones or breakdowns. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.autoPlan) registerAutoPlanRoutes(app, s.autoPlan);
};
