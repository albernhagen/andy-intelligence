import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  Run,
  SectionChanges,
  SectionEditRequest,
  SectionId,
  SectionPage,
  SectionSendResult,
  SectionsView,
} from "@andy/contracts";
import type { FirstFillService, SectionEditService, SectionService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Product and architecture sections (AI-738, ADR-0272): one page's sections read from the
 * project repo's default branch. MCP `read_sections` calls the same service. Who may read the
 * project is checked by the `/api` project-access middleware (AI-252) before this runs.
 * AI-740 (ADR-0286): owner-only edits held as pending changes, sent as one docs PR; MCP
 * `edit_section`, `list_section_changes`, `discard_section_change` and `send_section_changes`.
 * AI-741 (ADR-0297): the owner starts a first fill (drafts every empty section); MCP
 * `start_first_fill`.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectId = z.string().regex(/^[a-z][a-z0-9]{0,9}$/);
const Params = z.object({ projectId: ProjectId, page: SectionPage });
const SectionParams = z.object({ projectId: ProjectId, sectionId: SectionId });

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

const editErrors = {
  400: json(ErrorBody, "Not a section, or an invalid body"),
  403: json(ErrorBody, "Only the owner edits sections"),
  404: json(ErrorBody, "No such project, or no access to it"),
  422: json(
    ErrorBody,
    "Over the size cap (the message says the limit), a folder section, or no repo",
  ),
  429: json(ErrorBody, "Another change is being saved, or too many docs PRs this hour"),
  503: json(ErrorBody, "GitHub is not connected"),
};

const listRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/section-changes",
  request: { params: z.object({ projectId: ProjectId }) },
  responses: {
    200: json(SectionChanges, "Pending section changes and the open docs PR"),
    ...editErrors,
  },
});

const editRoute = createRoute({
  security: [{ bearer: [] }],
  method: "put",
  path: "/api/projects/{projectId}/section-changes/{sectionId}",
  request: {
    params: SectionParams,
    body: { content: { "application/json": { schema: SectionEditRequest } }, required: true },
  },
  responses: {
    200: json(SectionChanges, "Saved as a pending change (and committed on the open docs PR)"),
    ...editErrors,
  },
});

const discardRoute = createRoute({
  security: [{ bearer: [] }],
  method: "delete",
  path: "/api/projects/{projectId}/section-changes/{sectionId}",
  request: { params: SectionParams },
  responses: { 200: json(SectionChanges, "The pending change is gone"), ...editErrors },
});

const sendRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/section-changes/send",
  request: { params: z.object({ projectId: ProjectId }) },
  responses: {
    200: json(SectionSendResult, "The docs PR opened or updated, or nothing to send"),
    ...editErrors,
  },
});

const firstFillRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/first-fill",
  request: { params: z.object({ projectId: ProjectId }) },
  responses: {
    201: json(Run, "The first-fill task started; its drafts land as pending changes"),
    403: json(ErrorBody, "Only the owner starts it"),
    404: json(ErrorBody, "No such project, or no access to it"),
    409: json(ErrorBody, "One is in flight, or the dial or a cap is reached"),
    422: json(ErrorBody, "No empty section, no repo, or the sections can't be read"),
    503: json(ErrorBody, "GitHub is not connected"),
  },
});

export function registerSectionRoutes(
  app: OpenAPIHono<AuthEnv>,
  sections: SectionService,
  edits: SectionEditService,
  firstFill: FirstFillService | null = null,
): void {
  app.openapi(readRoute, async (c) => {
    const { projectId, page } = c.req.valid("param");
    return c.json(await sections.read(projectId, page, actorOf(c.get("identity"))), 200);
  });
  app.openapi(listRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(await edits.list(projectId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(editRoute, async (c) => {
    const { projectId, sectionId } = c.req.valid("param");
    const { markdown } = c.req.valid("json");
    const actor = actorOf(c.get("identity"));
    return c.json(await edits.edit(projectId, sectionId, markdown, actor), 200);
  });
  app.openapi(discardRoute, async (c) => {
    const { projectId, sectionId } = c.req.valid("param");
    return c.json(await edits.discard(projectId, sectionId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(sendRoute, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(await edits.send(projectId, actorOf(c.get("identity"))), 200);
  });
  if (firstFill) {
    app.openapi(firstFillRoute, async (c) => {
      const { projectId } = c.req.valid("param");
      return c.json(await firstFill.start(projectId, actorOf(c.get("identity"))), 201);
    });
  }
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerSectionRoutes(app, s.sections, s.sectionEdits, s.firstFill);
