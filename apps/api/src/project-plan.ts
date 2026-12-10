import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  DraftAnswerRequest,
  PlanChatTurnRequest,
  PlanChatView,
  Project,
  ProjectPlan,
  ProjectPlanDecision,
  ProjectPlanProposal,
  Run,
  Ticket,
} from "@andy/contracts";
import type { ProjectPlanService, RunService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import { streamChatTurn } from "./chat-sse";
import type { PlanChatService } from "./plan-chat-service";
import { PlanAnswerResult, PlanRedraftOutcome, type PlanQuestions } from "./plan-questions";
import type { RouteModule } from "./services";

/**
 * Project plans (AI-108, AI-65): the plan-project result goes in as a proposal; Andy approves
 * (one epic per milestone) or rejects with a reason. Owner-only (`can`). The result comes from
 * a plan-project agent task (AI-134, `POST .../plan/agent-task`), or is submitted here or with
 * MCP `submit_project_plan`.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const errors = {
  400: json(ErrorBody, "Invalid request"),
  403: json(ErrorBody, "Only the owner"),
  404: json(ErrorBody, "No such project"),
  409: json(ErrorBody, "No plan to decide, or one waits or is approved already"),
};

export const WaitingPlanView = z.object({
  projectId: Project.shape.id,
  key: Project.shape.key,
  name: Project.shape.name,
  plan: ProjectPlan,
});
export const PlanDecisionResult = z.object({ plan: ProjectPlan, epics: z.array(Ticket) });

const routes = {
  get: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/plan",
    request: { params: ProjectParams },
    responses: {
      200: json(z.object({ plan: ProjectPlan.nullable() }), "The project's plan; null: none yet"),
      404: errors[404],
    },
  }),
  propose: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/plan",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: ProjectPlanProposal } }, required: true },
    },
    responses: { 201: json(ProjectPlan, "Stored as a proposal for Andy"), ...errors },
  }),
  decide: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/plan/decision",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: ProjectPlanDecision } }, required: true },
    },
    responses: { 200: json(PlanDecisionResult, "Decided; epics created on approval"), ...errors },
  }),
  startTask: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/plan/agent-task",
    request: { params: ProjectParams },
    responses: {
      201: json(Run, "A plan-project agent task started; its result waits for Andy"),
      ...errors,
      409: json(
        ErrorBody,
        "A plan waits or is approved, a task is in flight, or the caps are reached",
      ),
      422: json(ErrorBody, "No repo"),
      502: json(ErrorBody, "Couldn't start it: GitHub isn't connected"),
      503: json(ErrorBody, "Nowhere to run it: GitHub isn't connected"),
    },
  }),
  answer: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/plan/answers",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: DraftAnswerRequest } }, required: true },
    },
    responses: {
      200: json(
        PlanAnswerResult,
        "Answered; when it settled the last open decision, the redraft it started (AI-486)",
      ),
      ...errors,
      409: json(ErrorBody, "No plan waits, or it has no such question"),
    },
  }),
  redraft: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/plan/redraft",
    request: { params: ProjectParams },
    responses: {
      200: json(PlanRedraftOutcome, "Redrafted in a chat turn, a task started, or why not"),
      ...errors,
      409: json(ErrorBody, "No answer yet, or a required question is still open"),
    },
  }),
  waiting: createRoute({
    ...secured,
    method: "get",
    path: "/api/project-plans/waiting",
    responses: { 200: json(z.array(WaitingPlanView), "Plans waiting for Andy, every project") },
  }),
};

export function registerProjectPlanRoutes(
  app: OpenAPIHono<AuthEnv>,
  plans: ProjectPlanService,
  runs: Pick<RunService, "requestProjectTask">,
  questions: PlanQuestions,
): void {
  app.openapi(routes.answer, async (c) =>
    c.json(
      await questions.answer(
        c.req.valid("param").projectId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
  app.openapi(routes.redraft, async (c) =>
    c.json(
      await questions.redraft(c.req.valid("param").projectId, actorOf(c.get("identity"))),
      200,
    ),
  );
  app.openapi(routes.startTask, async (c) =>
    c.json(
      await runs.requestProjectTask(
        c.req.valid("param").projectId,
        "plan-project",
        {},
        actorOf(c.get("identity")),
      ),
      201,
    ),
  );
  app.openapi(routes.get, async (c) =>
    c.json({ plan: await plans.get(c.req.valid("param").projectId) }, 200),
  );
  app.openapi(routes.propose, async (c) =>
    c.json(
      await plans.propose(
        c.req.valid("param").projectId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      201,
    ),
  );
  app.openapi(routes.decide, async (c) =>
    c.json(
      await plans.decide(
        c.req.valid("param").projectId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
  app.openapi(routes.waiting, async (c) => c.json(await plans.waiting(), 200));
}

const chatRoutes = {
  view: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/plan/chat",
    request: { params: ProjectParams },
    responses: {
      200: json(PlanChatView, "The plan chat, whether chat is on, and the project's plan"),
      403: errors[403],
      404: errors[404],
    },
  }),
  turn: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/plan/chat",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: PlanChatTurnRequest } }, required: true },
    },
    responses: {
      200: {
        content: { "text/event-stream": { schema: z.string() } },
        description:
          "Server-sent events, each `data` a PlanChatStreamEvent: `text` as the reply streams, then one `result` (done, off or failed), or one `error`",
      },
      400: errors[400],
      403: errors[403],
      404: errors[404],
      409: json(ErrorBody, "The plan is approved, or the conversation is at a cap: start over"),
    },
  }),
  clear: createRoute({
    ...secured,
    method: "delete",
    path: "/api/projects/{projectId}/plan/chat",
    request: { params: ProjectParams },
    responses: {
      204: { description: "The conversation is gone; the plan stays" },
      403: errors[403],
      404: errors[404],
    },
  }),
};

/** The plan chat's routes (AI-432, ADR-0179); MCP `plan_chat` reaches the same service. */
export function registerPlanChatRoutes(app: OpenAPIHono<AuthEnv>, chat: PlanChatService): void {
  app.openapi(chatRoutes.view, async (c) =>
    c.json(await chat.view(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
  app.openapi(chatRoutes.clear, async (c) => {
    await chat.clear(c.req.valid("param").projectId, actorOf(c.get("identity")));
    return c.body(null, 204);
  });
  app.openapi(chatRoutes.turn, async (c) => {
    const { projectId } = c.req.valid("param");
    const { message } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // Refusals known before any call answer as plain HTTP; the stream carries the rest.
    await chat.check(projectId, actor, message);
    return streamChatTurn(c, "plan-chat", (onEvent) =>
      chat.turn(projectId, actor, message, onEvent),
    ) as never;
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => {
  registerProjectPlanRoutes(app, s.plans, s.runs, s.planQuestions);
  registerPlanChatRoutes(app, s.planChat);
};
