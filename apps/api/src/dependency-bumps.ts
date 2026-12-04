import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { DependencyBumpView } from "@andy/contracts";
import type { DependencyBumps } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Start bump (AI-518): the inbox row's manual trigger for a security alert group's bump ticket,
 * when auto-bump is off, capped, or already tried that version. The same service as MCP
 * `start_bump`; the owner only (`requireCan`). No cap of its own: each start is Andy's click
 * (ADR-0191); one open bump per group still holds.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

export const StartBumpRequest = z
  .strictObject({ groupId: z.string().trim().min(1).max(500) })
  .openapi("StartBumpRequest");

const startBump = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/dependency-bumps",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: StartBumpRequest } }, required: true },
  },
  responses: {
    201: json(DependencyBumpView, "The bump ticket, in Up next"),
    403: json(ErrorBody, "Only the owner starts a bump"),
    404: json(ErrorBody, "Unknown project or alert group"),
    422: json(ErrorBody, "No fixed version yet, or a bump is already open"),
  },
});

export function registerDependencyBumpRoutes(
  app: OpenAPIHono<AuthEnv>,
  bumps: DependencyBumps,
): void {
  app.openapi(startBump, async (c) => {
    const { projectId } = c.req.valid("param");
    const { groupId } = c.req.valid("json");
    return c.json(await bumps.start(projectId, groupId, actorOf(c.get("identity"))), 201);
  });
}

/** Listed in `api-routes.ts` (AI-145). Absent without the bump ledger. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.dependencyBumps) registerDependencyBumpRoutes(app, s.dependencyBumps);
};
