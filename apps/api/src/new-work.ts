import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { NewWorkSort, NewWorkSortRequest } from "@andy/contracts";
import type { NewWorkSortService, SortTurn } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { ChatService } from "./chat-service";
import type { RouteModule } from "./services";

/**
 * Sorting new work (AI-916): the New dialog's first step. Andy's description in; ticket, epic or
 * milestone out, with the fields that kind's form starts from. Creates nothing. Owner only. MCP
 * `sort_new_work` reaches the same service.
 */

/**
 * The sort's chat turn on the project's `chat` route (Chat with Andy Intelligence, ADR-0234)
 * through the chat gateway: run, spend reservation, settle (ADR-0171). Nothing streams: the
 * answer is a few short fields.
 */
export function chatSortTurn(chat: Pick<ChatService, "turn">): SortTurn {
  return async (call) => {
    const turn = await chat.turn({
      ...call,
      step: "chat",
      fetchHosts: [],
      maxFetches: 0,
      onEvent: () => {},
    });
    if (turn.kind === "off") return turn;
    if (turn.kind === "failed") return { kind: "failed", runId: turn.run.id, reason: turn.reason };
    if (turn.stop === "paused" || turn.stop === "refused") {
      return { kind: "failed", runId: turn.run.id, reason: `the turn stopped: ${turn.stop}` };
    }
    return { kind: "done", runId: turn.run.id, toolInput: turn.toolInput };
  };
}

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});

const sortRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/new/sort",
  request: {
    params: z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) }),
    body: { content: { "application/json": { schema: NewWorkSortRequest } }, required: true },
  },
  responses: {
    200: json(
      NewWorkSort,
      "Ticket, epic or milestone with its drafted fields; a fallback ticket with the reason when Claude didn't sort it",
    ),
    400: json(ErrorBody, "Invalid description"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
  },
});

export function registerNewWorkRoutes(app: OpenAPIHono<AuthEnv>, sorter: NewWorkSortService) {
  app.openapi(sortRoute, async (c) =>
    c.json(
      await sorter.sort(
        c.req.valid("param").projectId,
        c.req.valid("json").text,
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerNewWorkRoutes(app, s.newWork);
