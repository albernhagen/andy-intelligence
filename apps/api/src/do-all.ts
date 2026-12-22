import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { DoAllPreview, DoAllRequest, DoAllRun } from "@andy/contracts";
import type { NeedsYouBatch } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Do all on a routine Needs-you group (AI-925, ADR-0317): the inbox summary's button lists the
 * group's rows first (`preview`), then runs only those (`run`), each through Autopilot's rule for
 * it, logged with Undo in the project's Autopilot log. Owner only, checked on every project read
 * and every row. MCP `act_on_group` is the same, except Merge all (AI-979): it runs here only.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const body = (schema: z.ZodType) => ({
  body: { content: { "application/json": { schema } }, required: true },
});

const preview = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/needs-you/do-all/preview",
  request: body(DoAllRequest.omit({ ids: true })),
  responses: {
    200: json(DoAllPreview, "The group's rows, at most the cap, with what Do all does to each"),
    403: json(ErrorBody, "Only the owner"),
    409: json(ErrorBody, "Do all on this group isn't available here"),
  },
});

const run = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/needs-you/do-all/run",
  request: body(DoAllRequest.required({ ids: true })),
  responses: {
    200: json(DoAllRun, "One result per row: done (with its Autopilot log id), skipped or failed"),
    403: json(ErrorBody, "Only the owner"),
    409: json(ErrorBody, "Do all on this group isn't available here"),
  },
});

export function registerDoAllRoutes(app: OpenAPIHono<AuthEnv>, doAll: NeedsYouBatch): void {
  app.openapi(preview, async (c) => {
    const { cluster, projectId } = DoAllRequest.parse(c.req.valid("json"));
    return c.json(await doAll.preview(actorOf(c.get("identity")), cluster, projectId), 200);
  });

  app.openapi(run, async (c) => {
    const { cluster, projectId, ids, pins } = DoAllRequest.parse(c.req.valid("json"));
    // Only this route passes `web`: MCP can't tell Andy from an agent, so it never merges (AI-979).
    const actor = actorOf(c.get("identity"));
    return c.json(await doAll.run(actor, cluster, projectId, ids ?? [], { via: "web", pins }), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145); absent without Autopilot. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.doAll) registerDoAllRoutes(app, s.doAll);
};
