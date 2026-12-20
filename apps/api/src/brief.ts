import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { BriefFound } from "@andy/contracts";
import type { BriefService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Reads of the project brief (AI-373, AI-484). The Product page writes it through its docs PR
 * (AI-744, AI-960); the brief form, chat, drafts and their routes were removed.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

/** The setup path's read (AI-373): is the brief on the default branch. */
export const BriefStatusView = z.discriminatedUnion("readable", [
  z.object({ readable: z.literal(true), onDefaultBranch: z.boolean() }),
  z.object({ readable: z.literal(false), problem: z.string() }),
]);

/** MCP `read_brief`'s read (AI-484): the file and its answers read back. */
export const BriefCurrentView = z.discriminatedUnion("readable", [
  z.object({
    readable: z.literal(true),
    repo: z.string(),
    defaultBranch: z.string(),
    markdown: z.string().nullable(),
    answers: BriefFound.nullable(),
    exact: z.boolean(),
  }),
  z.object({ readable: z.literal(false), problem: z.string() }),
]);

const currentRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/brief/current",
  request: { params: ProjectParams },
  responses: {
    200: json(BriefCurrentView, "The brief on the default branch and its answers"),
    403: json(ErrorBody, "Only the owner reads the brief"),
    404: json(ErrorBody, "No such project"),
  },
});

const statusRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/brief",
  request: { params: ProjectParams },
  responses: {
    200: json(BriefStatusView, "Whether the brief is on the default branch"),
    403: json(ErrorBody, "Only the owner reads the brief's state"),
    404: json(ErrorBody, "No such project"),
  },
});

export function registerBriefRoutes(app: OpenAPIHono<AuthEnv>, brief: BriefService): void {
  app.openapi(currentRoute, async (c) =>
    c.json(await brief.current(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
  app.openapi(statusRoute, async (c) =>
    c.json(await brief.status(c.req.valid("param").projectId, actorOf(c.get("identity"))), 200),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => {
  registerBriefRoutes(app, s.brief);
};
