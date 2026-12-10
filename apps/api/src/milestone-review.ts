import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  FindingDecisionInput,
  FindingId,
  MilestoneId,
  MilestoneReview,
  MilestoneReviewView,
  Run,
  Ticket,
  WaitingMilestoneReview,
} from "@andy/contracts";
import type { MilestoneReviewService, RunService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { ProjectAccess } from "./project-access";
import type { RouteModule } from "./services";

/**
 * Milestone reviews (AI-483, ADR-0200): when a milestone's last epic reaches Done, a read-only
 * milestone-review agent task reviews its architecture, security and product; Andy can also start
 * one (`POST .../review/agent-task`, at most 3 per milestone). He turns each finding into a ticket
 * or dismisses it, then marks the review done. Owner-only writes (`can`). MCP has the same
 * controls (`tools-milestone-review.ts`).
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const ProjectId = z.string().regex(/^[a-z][a-z0-9]{0,9}$/);
const Params = z.object({ projectId: ProjectId, milestoneId: MilestoneId });
const FindingParams = Params.extend({ findingId: FindingId });
const errors = {
  400: json(ErrorBody, "Invalid request"),
  403: json(ErrorBody, "Only the owner"),
  404: json(ErrorBody, "No such project, milestone, review or finding"),
  409: json(ErrorBody, "Not allowed now: the reason says why"),
};

export const FindingDecisionResult = z.object({
  review: MilestoneReview,
  /** The ticket the finding became; null when dismissed. */
  ticket: Ticket.nullable(),
});

const path = "/api/projects/{projectId}/milestones/{milestoneId}/review";
const routes = {
  get: createRoute({
    ...secured,
    method: "get",
    path,
    request: { params: Params },
    responses: {
      200: json(MilestoneReviewView, "The milestone's review (null: none yet) and its starts"),
      404: errors[404],
    },
  }),
  startTask: createRoute({
    ...secured,
    method: "post",
    path: `${path}/agent-task`,
    request: { params: Params },
    responses: {
      201: json(Run, "A milestone-review agent task started; its findings wait for Andy"),
      ...errors,
      409: json(
        ErrorBody,
        "Not approved, a review runs, no starts left, or a cap (dial, spend) is reached",
      ),
      422: json(ErrorBody, "No repo"),
      502: json(ErrorBody, "Couldn't start it: GitHub isn't connected"),
      503: json(ErrorBody, "Nowhere to run it: GitHub isn't connected"),
    },
  }),
  decide: createRoute({
    ...secured,
    method: "post",
    path: `${path}/findings/{findingId}/decision`,
    request: {
      params: FindingParams,
      body: { content: { "application/json": { schema: FindingDecisionInput } }, required: true },
    },
    responses: {
      200: json(FindingDecisionResult, "Decided: a ticket in Ideas, or dismissed"),
      ...errors,
    },
  }),
  done: createRoute({
    ...secured,
    method: "post",
    path: `${path}/done`,
    request: { params: Params },
    responses: {
      200: json(MilestoneReview, "Marked done: out of Needs-you; the next milestone may start"),
      ...errors,
    },
  }),
  waiting: createRoute({
    ...secured,
    method: "get",
    path: "/api/milestone-reviews/waiting",
    responses: {
      200: json(z.array(WaitingMilestoneReview), "Reviews waiting for Andy, every project"),
    },
  }),
  open: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/milestone-reviews/open",
    request: { params: z.object({ projectId: ProjectId }) },
    responses: {
      200: json(
        z.object({ milestoneIds: z.array(MilestoneId) }),
        "Milestones whose review isn't marked done (they hold later ones, milestones in order)",
      ),
    },
  }),
};

export function registerMilestoneReviewRoutes(
  app: OpenAPIHono<AuthEnv>,
  reviews: MilestoneReviewService,
  runs: Pick<RunService, "requestMilestoneReview">,
  access: ProjectAccess,
): void {
  app.openapi(routes.get, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    return c.json(await reviews.view(projectId, milestoneId), 200);
  });
  app.openapi(routes.startTask, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    return c.json(
      await runs.requestMilestoneReview(projectId, milestoneId, actorOf(c.get("identity"))),
      201,
    );
  });
  app.openapi(routes.decide, async (c) => {
    const { projectId, milestoneId, findingId } = c.req.valid("param");
    return c.json(
      await reviews.decide(
        projectId,
        milestoneId,
        findingId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      200,
    );
  });
  app.openapi(routes.done, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    return c.json(await reviews.markDone(projectId, milestoneId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(routes.waiting, async (c) => {
    // Every project's waiting reviews, kept to the ones this caller may read.
    const actor = actorOf(c.get("identity"));
    const all = await reviews.waiting();
    const readable = await Promise.all(all.map((w) => access.canRead(actor, w.projectId)));
    return c.json(
      all.filter((_, i) => readable[i]),
      200,
    );
  });
  app.openapi(routes.open, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json({ milestoneIds: await reviews.openIds(projectId) }, 200);
  });
}

/** Listed in `api-routes.ts`; absent without a review store. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.milestoneReviews)
    registerMilestoneReviewRoutes(app, s.milestoneReviews, s.runs, s.deps.projectAccess);
};
