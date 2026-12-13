import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  MilestoneId,
  MilestoneInterviewAcceptResult,
  MilestoneInterviewAnswerRequest,
  MilestoneInterviewAnswerResult,
  MilestoneInterviewTurnRequest,
  MilestoneInterviewView,
  WaitingMilestoneInterview,
} from "@andy/contracts";
import { actorOf, type AuthEnv } from "./auth";
import { streamChatTurn } from "./chat-sse";
import type { MilestoneInterviewService } from "./milestone-interview-service";
import type { RouteModule } from "./services";

/**
 * The milestone interview's routes (AI-434, ADR-0181), under /api: read the interview, send a
 * message (the reply streams as server-sent events), start over, and accept the proposal
 * (AI-452: its epics and stories are created, once). Owner only. MCP `milestone_interview`,
 * `milestone_interview_reset` and `milestone_interview_accept` reach the same service.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const Params = z.object({
  projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/),
  milestoneId: MilestoneId,
});
const path = "/api/projects/{projectId}/milestones/{milestoneId}/interview";

const routes = {
  view: createRoute({
    ...secured,
    method: "get",
    path,
    request: { params: Params },
    responses: {
      200: json(
        MilestoneInterviewView,
        "The milestone's interview, its proposal, and whether chat is on",
      ),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or milestone"),
    },
  }),
  turn: createRoute({
    ...secured,
    method: "post",
    path,
    request: {
      params: Params,
      body: {
        content: { "application/json": { schema: MilestoneInterviewTurnRequest } },
        required: true,
      },
    },
    responses: {
      200: {
        content: { "text/event-stream": { schema: z.string() } },
        description:
          "Server-sent events, each `data` a MilestoneInterviewStreamEvent: `text` as the reply streams, then one `result` (done, off or failed), or one `error`",
      },
      400: json(ErrorBody, "Invalid message"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or milestone"),
      409: json(
        ErrorBody,
        "The milestone isn't approved, another milestone's interview is under way, or the interview is at a cap: start over",
      ),
    },
  }),
  accept: createRoute({
    ...secured,
    method: "post",
    path: `${path}/accept`,
    request: { params: Params },
    responses: {
      200: json(
        MilestoneInterviewAcceptResult,
        "The epics now on the milestone, each with its child tickets; the interview is gone",
      ),
      202: json(
        MilestoneInterviewAcceptResult,
        "Accepted and queued (AI-893): `queued` true, no tickets yet; the interview's `accepting` shows them being created",
      ),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or milestone"),
      409: json(
        ErrorBody,
        "Nothing to accept, the milestone isn't approved, the proposal fails a ticket check or a cap, or an accept is running: nothing was created by this call and the draft is kept",
      ),
    },
  }),
  answer: createRoute({
    ...secured,
    method: "post",
    path: `${path}/answers`,
    request: {
      params: Params,
      body: {
        content: { "application/json": { schema: MilestoneInterviewAnswerRequest } },
        required: true,
      },
    },
    responses: {
      200: json(
        MilestoneInterviewAnswerResult,
        "The draft with the answer; `redraft`: the turn the last required answer started (AI-485), or null; `due`: this answer made a redraft due (AI-863)",
      ),
      400: json(ErrorBody, "Invalid answer"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or milestone"),
      409: json(
        ErrorBody,
        "No draft, a newer draft, no such question, or an accept has started: nothing stored",
      ),
    },
  }),
  waiting: createRoute({
    ...secured,
    method: "get",
    path: "/api/milestone-interviews/waiting",
    responses: {
      200: json(
        z.array(WaitingMilestoneInterview),
        "Milestone interviews whose drafts ask questions, every project (AI-485); empty for anyone but the owner",
      ),
    },
  }),
  clear: createRoute({
    ...secured,
    method: "delete",
    path,
    request: { params: Params },
    responses: {
      204: { description: "The interview and its proposal are gone" },
      409: json(ErrorBody, "An accept is running: try again in a few minutes"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or milestone"),
    },
  }),
};

export function registerMilestoneInterviewRoutes(
  app: OpenAPIHono<AuthEnv>,
  interview: MilestoneInterviewService,
): void {
  app.openapi(routes.view, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    return c.json(await interview.view(projectId, milestoneId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(routes.accept, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    const result = await interview.accept(projectId, milestoneId, actorOf(c.get("identity")));
    return result.queued ? c.json(result, 202) : c.json(result, 200);
  });
  app.openapi(routes.answer, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    const body = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // AI-485: the last required answer runs a whole redraft turn before it answers.
    c.get("extendDeadline")?.();
    return c.json(await interview.answer(projectId, milestoneId, actor, body, "ui"), 200);
  });
  app.openapi(routes.waiting, async (c) =>
    c.json(await interview.waiting(actorOf(c.get("identity"))), 200),
  );
  app.openapi(routes.clear, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    await interview.clear(projectId, milestoneId, actorOf(c.get("identity")));
    return c.body(null, 204);
  });
  app.openapi(routes.turn, async (c) => {
    const { projectId, milestoneId } = c.req.valid("param");
    const { message } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // Refusals known before any call answer as plain HTTP; the stream carries the rest.
    await interview.check(projectId, milestoneId, actor, message);
    return streamChatTurn(c, "milestone-chat", (onEvent) =>
      interview.turn(projectId, milestoneId, actor, message, onEvent),
    ) as never;
  });
}

/** Listed in `api-routes.ts` (AI-145). Absent without a milestone store. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.milestoneInterview) registerMilestoneInterviewRoutes(app, s.milestoneInterview);
};
