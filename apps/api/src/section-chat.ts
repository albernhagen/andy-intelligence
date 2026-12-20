import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  SectionChatProposalAction,
  SectionChatTurnRequest,
  SectionChatView,
} from "@andy/contracts";
import { actorOf, type AuthEnv } from "./auth";
import { streamChatTurn } from "./chat-sse";
import type { SectionChatService } from "./section-chat-service";
import type { RouteModule } from "./services";

/**
 * Ask for changes (AI-742, ADR-0318): the one chat box on the Product and Architecture pages.
 * MCP `ask_for_changes`, `ask_for_changes_act` and `ask_for_changes_reset` reach the same
 * service. Who may read the project is checked by the `/api` project-access middleware (AI-252);
 * the service allows the owner only.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const owner = {
  403: json(ErrorBody, "Only the owner"),
  404: json(ErrorBody, "No such project, or no access to it"),
};

const viewRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/ask",
  request: { params: ProjectParams },
  responses: {
    200: json(SectionChatView, "The conversation, its proposed edits and whether chat is on"),
    ...owner,
  },
});

const turnRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/ask",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: SectionChatTurnRequest } }, required: true },
  },
  responses: {
    200: {
      content: { "text/event-stream": { schema: z.string() } },
      description:
        "Server-sent events, each `data` a SectionChatStreamEvent: `text` as the reply streams, then one `result` (done, off or failed), or one `error`",
    },
    400: json(ErrorBody, "Invalid ask"),
    409: json(ErrorBody, "The chat is at its message, character or spend cap: start it over"),
    ...owner,
  },
});

const actRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/ask/proposals/{proposalId}",
  request: {
    params: ProjectParams.extend({ proposalId: z.string().min(1).max(64) }),
    body: {
      content: { "application/json": { schema: SectionChatProposalAction } },
      required: true,
    },
  },
  responses: {
    200: json(SectionChatView, "Kept, or discarded with the earlier edit put back"),
    409: json(ErrorBody, "Already discarded, failed, or the section was edited since"),
    ...owner,
  },
});

const clearRoute = createRoute({
  security: [{ bearer: [] }],
  method: "delete",
  path: "/api/projects/{projectId}/ask",
  request: { params: ProjectParams },
  responses: {
    204: { description: "The conversation and its proposals are gone; stored edits stay" },
    ...owner,
  },
});

export function registerSectionChatRoutes(
  app: OpenAPIHono<AuthEnv>,
  chat: SectionChatService,
): void {
  app.openapi(viewRoute, async (c) =>
    c.json(await chat.view(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
  app.openapi(clearRoute, async (c) => {
    await chat.clear(c.req.valid("param").projectId, actorOf(c.get("identity")));
    return c.body(null, 204);
  });
  app.openapi(actRoute, async (c) => {
    const { projectId, proposalId } = c.req.valid("param");
    const { action } = c.req.valid("json");
    return c.json(await chat.act(projectId, actorOf(c.get("identity")), proposalId, action), 200);
  });
  app.openapi(turnRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    const { message } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    // Refusals known before any call (a cap) answer as plain HTTP; the stream carries the rest.
    await chat.check(projectId, actor, message);
    return streamChatTurn(c, "section-chat", (onEvent) =>
      chat.turn(projectId, actor, message, onEvent),
    );
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerSectionChatRoutes(app, s.sectionChat);
