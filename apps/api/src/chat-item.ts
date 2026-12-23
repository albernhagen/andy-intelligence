import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  ChatAnchorRef,
  ChatProposalDecision,
  ChatProposalSettled,
  ItemChatTurnRequest,
  ItemChatView,
} from "@andy/contracts";
import { actorOf, type AuthEnv } from "./auth";
import type { ItemChatService } from "./chat-item-service";
import { streamChatTurn } from "./chat-sse";
import type { RouteModule } from "./services";

/**
 * Chat with Andy Intelligence (AI-645, ADR-0234): the drawer's conversation per anchor, and
 * Confirm or Dismiss on a proposed action (AI-646). MCP `chat`, `chat_history`, `chat_reset` and
 * `chat_confirm` reach the same service. Who may read the project is
 * checked by the `/api` project-access middleware (AI-252); the service allows the owner only and
 * finds the anchor inside that project.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const AnchorQuery = z.object({ anchor: ChatAnchorRef });
const owner = {
  403: json(ErrorBody, "Only the owner"),
  404: json(ErrorBody, "No such project or anchor, or no access to it"),
};

const viewRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/chat",
  request: { params: ProjectParams, query: AnchorQuery },
  responses: {
    200: json(ItemChatView, "The anchor's conversation and whether chat is on"),
    400: json(ErrorBody, "Invalid anchor"),
    ...owner,
  },
});

const turnRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/chat",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: ItemChatTurnRequest } }, required: true },
  },
  responses: {
    200: {
      content: { "text/event-stream": { schema: z.string() } },
      description:
        "Server-sent events, each `data` an ItemChatStreamEvent: `text` as the reply streams, then one `result` (done, off or failed), or one `error`",
    },
    400: json(ErrorBody, "Invalid message or anchor"),
    409: json(ErrorBody, "The chat is at its message, character or spend cap: start it over"),
    ...owner,
  },
});

const clearRoute = createRoute({
  security: [{ bearer: [] }],
  method: "delete",
  path: "/api/projects/{projectId}/chat",
  request: { params: ProjectParams, query: AnchorQuery },
  responses: {
    204: { description: "The anchor's conversation is gone" },
    ...owner,
  },
});

const settleRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/chat/proposals/{proposalId}",
  request: {
    params: ProjectParams.extend({ proposalId: z.string().min(1).max(64) }),
    body: { content: { "application/json": { schema: ChatProposalDecision } }, required: true },
  },
  responses: {
    200: json(ChatProposalSettled, "The proposal as settled: dismissed, done or failed"),
    400: json(ErrorBody, "Invalid decision or anchor"),
    409: json(
      ErrorBody,
      "Already settled, or stale: the item changed after it was proposed (marked stale)",
    ),
    ...owner,
  },
});

export function registerItemChatRoutes(app: OpenAPIHono<AuthEnv>, chat: ItemChatService): void {
  app.openapi(viewRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { anchor } = c.req.valid("query");
    return c.json(await chat.view(projectId, actorOf(c.get("identity")), anchor), 200);
  });
  app.openapi(clearRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { anchor } = c.req.valid("query");
    await chat.clear(projectId, actorOf(c.get("identity")), anchor);
    return c.body(null, 204);
  });
  app.openapi(settleRoute, async (c) => {
    const { projectId, proposalId } = c.req.valid("param");
    const { anchor, decision } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    return c.json(await chat.settle(projectId, actor, anchor, proposalId, decision), 200);
  });
  app.openapi(turnRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { anchor, message } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // Refusals known before any call (a cap, an unknown anchor) answer as plain HTTP.
    await chat.check(projectId, actor, anchor, message);
    return streamChatTurn(c, "item-chat", (onEvent) =>
      chat.turn(projectId, actor, anchor, message, onEvent),
    );
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerItemChatRoutes(app, s.itemChat);
