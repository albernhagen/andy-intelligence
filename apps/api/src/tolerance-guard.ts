import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { Ticket } from "@andy/contracts";
import { dashboardWindow, ToleranceGuard, type DashboardReader } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule, Services } from "./services";

/**
 * The weekly outcome guard (AI-1069): its check runs on the weekly review pass (`watchdog.ts`),
 * and a `tolerance_lowered` row's Restore button is the route below. Stateless, so each use builds
 * one from the shared services.
 */
export function toleranceGuard(s: Pick<Services, "tracker" | "dashboard" | "now">): ToleranceGuard {
  return new ToleranceGuard({
    tracker: s.tracker,
    outcomes: latestOutcomeWeek(s.dashboard, s.now),
    now: s.now,
  });
}

/**
 * A project's latest finished UTC week of outcome numbers: the first of a two-week window (the
 * second is the week under way). Null when the read fails, so the project is skipped this week.
 */
export function latestOutcomeWeek(dashboard: Pick<DashboardReader, "project">, now: () => Date) {
  return async (projectId: string) => {
    try {
      const week = (await dashboard.project(projectId, dashboardWindow(now(), 2))).weeks[0];
      return week ? { start: week.start, outcomes: week.outcomes } : null;
    } catch {
      return null;
    }
  };
}

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const ok = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const TicketParams = z.object({
  projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/),
  ticketId: z.uuid(),
});

const restoreRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/tickets/{ticketId}/restore-tolerance",
  request: { params: TicketParams },
  responses: {
    200: ok(Ticket, "The Tolerance set back to before the row; the row's ticket moved to Done"),
    400: ok(ErrorBody, "Invalid request"),
    403: ok(ErrorBody, "Not allowed"),
    404: ok(ErrorBody, "Not found"),
    422: ok(ErrorBody, "Not a lowered-Tolerance row"),
  },
});

export function registerToleranceRoutes(app: OpenAPIHono<AuthEnv>, guard: () => ToleranceGuard) {
  app.openapi(restoreRoute, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await guard().restore(projectId, ticketId, actorOf(c.get("identity"))), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerToleranceRoutes(app, () => toleranceGuard(s));
