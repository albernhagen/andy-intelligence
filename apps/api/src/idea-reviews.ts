import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { IdeaReview, IdeaReviewResponse } from "@andy/contracts";
import type { IdeaReviewService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Ideas review (AI-1292, ADR-0618): Board → Ideas reads the project's latest review and asks for
 * a new one. Recommendations only: accepting them goes through the Ideas page's existing moves.
 * Reading needs project access (the /api middleware); reviewing is owner only, since a turn spends.
 * MCP `review_ideas` reaches the same service.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const params = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const getRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/ideas/review",
  request: { params },
  responses: {
    200: json(IdeaReviewResponse, "The latest ideas review, or null before the first"),
    403: json(ErrorBody, "No access to the project"),
  },
});

const postRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/ideas/review",
  request: { params },
  responses: {
    200: json(IdeaReview, "The new review; status failed says why when no turn could run"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
  },
});

export function registerIdeaReviewRoutes(app: OpenAPIHono<AuthEnv>, reviews: IdeaReviewService) {
  app.openapi(getRoute, async (c) =>
    c.json({ review: await reviews.get(c.req.valid("param").projectId) }, 200),
  );
  app.openapi(postRoute, async (c) =>
    c.json(await reviews.review(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerIdeaReviewRoutes(app, s.ideaReviews);
