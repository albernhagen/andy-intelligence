import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  IdeateChatTurnRequest,
  IdeateChatView,
  IdeateSubmission,
  IdeateTaskRequest,
  ProposedPullRequest,
  Question,
  Run,
  Ticket,
} from "@andy/contracts";
import type { IdeateService, RunService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import { streamChatTurn } from "./chat-sse";
import type { IdeateChatService } from "./ideate-chat-service";
import type { RouteModule } from "./services";

/**
 * Ideation (AI-114, ADR-0050): an idea and the ideate procedure's result in; an epic in Ideas
 * with a spec PR, or an Ideas ticket with one question, out. Owner-only (`can`). The result
 * comes from an ideate agent task (AI-134, `POST .../ideate/agent-task` with the idea), from
 * Claude desktop (MCP `ideate`), or here.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

export const IdeateResultView = z.discriminatedUnion("outcome", [
  z.object({
    outcome: z.literal("epic"),
    epic: Ticket,
    specPullRequest: ProposedPullRequest.nullable(),
  }),
  z.object({ outcome: z.literal("question"), ticket: Ticket, question: Question }),
]);

const ideateRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/ideate",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: IdeateSubmission } }, required: true },
  },
  responses: {
    201: json(IdeateResultView, "An epic and its spec PR, or a ticket with one question"),
    400: json(ErrorBody, "Invalid result (fields that don't fit the outcome included)"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
    409: json(ErrorBody, "The spec file already exists: pick another slug"),
    422: json(ErrorBody, "No repo with the App (GitHub not connected)"),
    429: json(ErrorBody, "The hourly cap on ideas is reached"),
  },
});

const ideateTaskRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/ideate/agent-task",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: IdeateTaskRequest } }, required: true },
  },
  responses: {
    201: json(Run, "A shape-an-idea agent task started on the idea"),
    400: json(ErrorBody, "Invalid idea"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
    409: json(ErrorBody, "A shape-an-idea task is in flight, or the agent-task caps are reached"),
    422: json(ErrorBody, "No repo"),
    502: json(ErrorBody, "Couldn't start it: GitHub isn't connected"),
    503: json(ErrorBody, "Nowhere to run it: GitHub isn't connected"),
  },
});

export function registerIdeateRoutes(
  app: OpenAPIHono<AuthEnv>,
  ideate: IdeateService,
  runs: Pick<RunService, "requestProjectTask">,
): void {
  app.openapi(ideateTaskRoute, async (c) =>
    c.json(
      await runs.requestProjectTask(
        c.req.valid("param").projectId,
        "ideate",
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      201,
    ),
  );
  app.openapi(ideateRoute, async (c) =>
    c.json(
      await ideate.submit(
        c.req.valid("param").projectId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      201,
    ),
  );
}

const secured = { security: [{ bearer: [] }] };
const chatRoutes = {
  view: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/ideate/chat",
    request: { params: ProjectParams },
    responses: {
      200: json(
        IdeateChatView,
        "The shape-an-idea chat, whether chat is on, and the proposal to record",
      ),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project"),
    },
  }),
  turn: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/ideate/chat",
    request: {
      params: ProjectParams,
      body: { content: { "application/json": { schema: IdeateChatTurnRequest } }, required: true },
    },
    responses: {
      200: {
        content: { "text/event-stream": { schema: z.string() } },
        description:
          "Server-sent events, each `data` an IdeateChatStreamEvent: `text` as the reply streams, then one `result` (done, off or failed), or one `error`",
      },
      400: json(ErrorBody, "Invalid message"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project"),
      409: json(ErrorBody, "The conversation is at a cap: start over"),
    },
  }),
  clear: createRoute({
    ...secured,
    method: "delete",
    path: "/api/projects/{projectId}/ideate/chat",
    request: { params: ProjectParams },
    responses: {
      204: { description: "The conversation and its proposal are gone; nothing was created" },
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project"),
    },
  }),
  record: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/ideate/chat/record",
    request: { params: ProjectParams },
    responses: {
      201: json(IdeateResultView, "The epic in Ideas and its spec PR; the conversation is gone"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project"),
      409: json(
        ErrorBody,
        "No proposal yet, it is being recorded, or the spec file already exists: ask for another path",
      ),
      422: json(ErrorBody, "No repo with the App (GitHub not connected)"),
      429: json(ErrorBody, "The hourly cap on ideas is reached"),
    },
  }),
};

/** The ideate chat's routes (AI-433, ADR-0180); MCP `ideate_chat` reaches the same service. */
export function registerIdeateChatRoutes(app: OpenAPIHono<AuthEnv>, chat: IdeateChatService): void {
  app.openapi(chatRoutes.view, async (c) =>
    c.json(await chat.view(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
  app.openapi(chatRoutes.clear, async (c) => {
    await chat.clear(c.req.valid("param").projectId, actorOf(c.get("identity")));
    return c.body(null, 204);
  });
  app.openapi(chatRoutes.record, async (c) =>
    c.json(await chat.record(c.req.valid("param").projectId, actorOf(c.get("identity"))), 201),
  );
  app.openapi(chatRoutes.turn, async (c) => {
    const { projectId } = c.req.valid("param");
    const { message } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // Refusals known before any call answer as plain HTTP; the stream carries the rest.
    await chat.check(projectId, actor, message);
    return streamChatTurn(c, "ideate-chat", (onEvent) =>
      chat.turn(projectId, actor, message, onEvent),
    ) as never;
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => {
  registerIdeateRoutes(app, s.ideate, s.runs);
  registerIdeateChatRoutes(app, s.ideateChat);
};
