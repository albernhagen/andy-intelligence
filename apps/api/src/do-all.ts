import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { DoAllPreview, DoAllRequest, DoAllRun } from "@andy/contracts";
import { DomainError, type NeedsYouBatch } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Do all on a routine Needs-you group (AI-925, ADR-0317): the inbox summary's button lists the
 * group's rows first (`preview`), then runs only those (`run`), each through Autopilot's rule for
 * it, logged with Undo in the project's Autopilot log. Owner only, checked on every project read
 * and every row. MCP `act_on_group` is the same, except Merge all (AI-979): it runs here only.
 * AI-1222: a body `section` instead of `cluster` takes every group in that inbox section at once.
 * AI-1223: `inbox: true` takes every section at once, with the same cap.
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
    422: json(ErrorBody, "Not exactly one of a group, a section or the inbox"),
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
    422: json(ErrorBody, "Not exactly one of a group, a section or the inbox"),
  },
});

/** The request's one scope: a group, a section (AI-1222) or the whole inbox (AI-1223). */
function scopeOf(req: DoAllRequest) {
  const set = [req.cluster, req.section, req.inbox].filter((v) => v !== undefined).length;
  if (set !== 1)
    throw new DomainError(
      "invalid_field",
      "Send one of a group (`cluster`), a `section` or `inbox`",
    );
  if (req.section) return { section: req.section } as const;
  if (req.cluster) return { cluster: req.cluster } as const;
  return { inbox: true } as const;
}

export function registerDoAllRoutes(app: OpenAPIHono<AuthEnv>, doAll: NeedsYouBatch): void {
  app.openapi(preview, async (c) => {
    const req = DoAllRequest.parse(c.req.valid("json"));
    const scope = scopeOf(req);
    const actor = actorOf(c.get("identity"));
    return c.json(
      "inbox" in scope
        ? await doAll.previewInbox(actor, req.projectId)
        : "section" in scope
          ? await doAll.previewSection(actor, scope.section, req.projectId)
          : await doAll.preview(actor, scope.cluster, req.projectId),
      200,
    );
  });

  app.openapi(run, async (c) => {
    const { projectId, ids = [], pins, clusters, ...req } = DoAllRequest.parse(c.req.valid("json"));
    const scope = scopeOf({ projectId, ...req });
    // Only this route passes `web`: MCP can't tell Andy from an agent, so it never merges (AI-979).
    const actor = actorOf(c.get("identity"));
    return c.json(
      "cluster" in scope
        ? await doAll.run(actor, scope.cluster, projectId, ids, { via: "web", pins })
        : await doAll.runSection(actor, {
            ...("section" in scope ? { section: scope.section } : {}),
            projectId,
            ids,
            via: "web",
            pins,
            clusters,
          }),
      200,
    );
  });
}

/** Listed in `api-routes.ts` (AI-145); absent without Autopilot. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.doAll) registerDoAllRoutes(app, s.doAll);
};
