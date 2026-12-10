import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { SectionPage, SectionsView } from "@andy/contracts";
import type { SectionService } from "@andy/domain";
import type { AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Product and architecture sections (AI-738, ADR-0272): one page's sections read from the
 * project repo's default branch. MCP `read_sections` calls the same service. Who may read the
 * project is checked by the `/api` project-access middleware (AI-252) before this runs.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const Params = z.object({
  projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/),
  page: SectionPage,
});

const readRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/sections/{page}",
  request: { params: Params },
  responses: {
    200: json(SectionsView, "Every section of the page with its text, path and last confirmed"),
    400: json(ErrorBody, "Not a page: product or architecture"),
    404: json(ErrorBody, "No such project, or no access to it"),
  },
});

export function registerSectionRoutes(app: OpenAPIHono<AuthEnv>, sections: SectionService): void {
  app.openapi(readRoute, async (c) => {
    const { projectId, page } = c.req.valid("param");
    return c.json(await sections.read(projectId, page), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerSectionRoutes(app, s.sections);
