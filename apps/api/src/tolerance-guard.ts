import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AcceptToleranceLimit,
  GuardedOutcome,
  Ticket,
  ToleranceLimitsReview,
} from "@andy/contracts";
import {
  dashboardWindow,
  ToleranceGuard,
  ToleranceReview,
  type DashboardReader,
} from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { ProjectAccess } from "./project-access";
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

/** The tolerance limits review (AI-1250): read on request from the Insights numbers. */
export function toleranceReview(s: Pick<Services, "tracker" | "dashboard" | "now">) {
  return new ToleranceReview({ tracker: s.tracker, dashboard: s.dashboard, now: s.now });
}

const reviewRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/tolerance-review",
  responses: {
    200: ok(ToleranceLimitsReview, "Each outcome limit over the last 12 finished weeks"),
  },
});

const acceptRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/tolerance-review/accept",
  request: { body: { content: { "application/json": { schema: AcceptToleranceLimit } } } },
  responses: {
    200: ok(
      z.object({ outcome: GuardedOutcome, limit: z.number(), projects: z.array(z.string()) }),
      "The limit changed on every covered project whose limit was tighter",
    ),
    400: ok(ErrorBody, "Invalid request"),
    403: ok(ErrorBody, "Not allowed"),
    422: ok(ErrorBody, "The review no longer recommends this change, or is partial"),
  },
});

export function registerToleranceRoutes(
  app: OpenAPIHono<AuthEnv>,
  guard: () => ToleranceGuard,
  review: () => ToleranceReview,
  access: ProjectAccess,
) {
  app.openapi(restoreRoute, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await guard().restore(projectId, ticketId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(reviewRoute, async (c) => {
    const actor = actorOf(c.get("identity"));
    const { review: got } = await review().read((id) => access.canRead(actor, id), actor);
    return c.json(got, 200);
  });
  app.openapi(acceptRoute, async (c) => {
    const actor = actorOf(c.get("identity"));
    const { outcome, limit } = c.req.valid("json");
    const done = await review().accept(outcome, limit, actor, (id) => access.canRead(actor, id));
    return c.json(done, 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerToleranceRoutes(
    app,
    () => toleranceGuard(s),
    () => toleranceReview(s),
    s.deps.projectAccess,
  );
