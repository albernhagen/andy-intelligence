import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { ProposedPullRequest } from "@andy/contracts";
import type { ArchitectureSeedService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * The architecture foundation (AI-494): what the project repo has, and the owner-only PR that
 * adds what is missing, rendered from the merged brief. MCP `architecture_status` and
 * `seed_architecture` call the same service.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const FileStatus = z.object({
  path: z.string(),
  state: z.enum(["present", "missing", "stale"]),
});

export const ArchitectureStatusView = z.discriminatedUnion("readable", [
  z.object({
    readable: z.literal(true),
    briefOnDefaultBranch: z.boolean(),
    files: z.array(FileStatus),
    blocked: z.string().nullable(),
  }),
  z.object({ readable: z.literal(false), problem: z.string() }),
]);

export const ArchitectureSeedView = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("opened"),
    pullRequest: ProposedPullRequest,
    files: z.array(z.string()),
  }),
  z.object({ status: z.literal("nothing_to_do"), reason: z.string() }),
]);

const statusRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/architecture",
  request: { params: ProjectParams },
  responses: {
    200: json(ArchitectureStatusView, "What the repo has of its architecture foundation"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
  },
});

const seedRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/architecture",
  request: { params: ProjectParams },
  responses: {
    201: json(ArchitectureSeedView, "A PR adds what was missing"),
    200: json(ArchitectureSeedView, "No PR: the brief isn't merged, or nothing is missing"),
    403: json(ErrorBody, "Only the owner"),
    404: json(ErrorBody, "No such project"),
    422: json(ErrorBody, "No repo with the App, or GitHub not connected"),
    429: json(ErrorBody, "The hourly cap on architecture PRs is reached"),
  },
});

export function registerArchitectureRoutes(
  app: OpenAPIHono<AuthEnv>,
  architecture: ArchitectureSeedService,
): void {
  app.openapi(statusRoute, async (c) =>
    c.json(
      await architecture.status(c.req.valid("param").projectId, actorOf(c.get("identity"))),
      200,
    ),
  );
  app.openapi(seedRoute, async (c) => {
    const result = await architecture.propose(
      c.req.valid("param").projectId,
      actorOf(c.get("identity")),
    );
    return result.status === "opened" ? c.json(result, 201) : c.json(result, 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerArchitectureRoutes(app, s.architecture);
