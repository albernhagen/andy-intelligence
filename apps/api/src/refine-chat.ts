import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { RefineChatApplyResult, RefineChatTurnRequest, RefineChatView } from "@andy/contracts";
import { actorOf, type AuthEnv } from "./auth";
import { streamChatTurn } from "./chat-sse";
import type { RefineChatService } from "./refine-chat-service";
import type { RouteModule } from "./services";

/**
 * The refine chat's routes (AI-436, ADR-0187), under /api: read a ticket's refine chat, send a
 * message (the reply streams as server-sent events), start over, and apply the proposal to the
 * ticket. Owner only. MCP `refine_chat`, `refine_chat_reset` and `refine_chat_apply` reach the
 * same service.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const Params = z.object({
  projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/),
  ticketId: z.uuid(),
});
const path = "/api/projects/{projectId}/tickets/{ticketId}/refine-chat";

const routes = {
  view: createRoute({
    ...secured,
    method: "get",
    path,
    request: { params: Params },
    responses: {
      200: json(
        RefineChatView,
        "The ticket's refine chat, its proposal, whether chat is on and whether the ticket can be refined now",
      ),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or ticket"),
    },
  }),
  turn: createRoute({
    ...secured,
    method: "post",
    path,
    request: {
      params: Params,
      body: {
        content: { "application/json": { schema: RefineChatTurnRequest } },
        required: true,
      },
    },
    responses: {
      200: {
        content: { "text/event-stream": { schema: z.string() } },
        description:
          "Server-sent events, each `data` a RefineChatStreamEvent: `text` as the reply streams, then one `result` (done, off or failed), or one `error`",
      },
      400: json(ErrorBody, "Invalid message"),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or ticket"),
      409: json(
        ErrorBody,
        "The ticket isn't in the backlog (Ideas or Up next, ADR-0233), is an epic or has open questions, another ticket's refine chat is under way, or the chat is at a cap: apply or start over",
      ),
    },
  }),
  apply: createRoute({
    ...secured,
    method: "post",
    path: `${path}/apply`,
    request: { params: Params },
    responses: {
      200: json(
        RefineChatApplyResult,
        "The ticket has the proposal's fields; its open gaps were asked or assumed; the chat is gone",
      ),
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or ticket"),
      409: json(
        ErrorBody,
        "Nothing to apply, the ticket left the backlog, or an apply is running: nothing was written and the proposal is kept",
      ),
    },
  }),
  clear: createRoute({
    ...secured,
    method: "delete",
    path,
    request: { params: Params },
    responses: {
      204: { description: "The conversation and its proposal are gone; the ticket is untouched" },
      403: json(ErrorBody, "Only the owner"),
      404: json(ErrorBody, "No such project or ticket"),
      409: json(ErrorBody, "The chat changed just now: try again"),
    },
  }),
};

export function registerRefineChatRoutes(
  app: OpenAPIHono<AuthEnv>,
  refineChat: RefineChatService,
): void {
  app.openapi(routes.view, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await refineChat.view(projectId, ticketId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(routes.apply, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await refineChat.apply(projectId, ticketId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(routes.clear, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    await refineChat.clear(projectId, ticketId, actorOf(c.get("identity")));
    return c.body(null, 204);
  });
  app.openapi(routes.turn, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const { message } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // Refusals known before any call answer as plain HTTP; the stream carries the rest.
    await refineChat.check(projectId, ticketId, actor, message);
    return streamChatTurn(c, "refine-chat", (onEvent) =>
      refineChat.turn(projectId, ticketId, actor, message, onEvent),
    ) as never;
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => {
  registerRefineChatRoutes(app, s.refineChat);
};
