import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { ChangeRecord, ChangeRecordId, type ChangeRecord as Record_ } from "@andy/contracts";
import type { ChangeRecords } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { ProjectAccess } from "./project-access";
import type { RouteModule } from "./services";

/**
 * Change records (AI-941, ADR-0507) under /api (Firebase sign-in + allow-list): did a merged
 * improvement help? The path's project is the source's (the config proposal's project, or the
 * platform project for a platform fix ticket) and is checked by the project-access middleware;
 * a record whose measured project the caller can't read is left out like an unknown one.
 */

const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

const routes = {
  list: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/change-records",
    request: { params: ProjectParams },
    responses: {
      200: json(
        z.array(ChangeRecord),
        "The project's latest 20 change records, newest merge first: signal, before and after numbers, verdict",
      ),
    },
  }),
  get: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/change-records/{recordId}",
    request: { params: ProjectParams.extend({ recordId: ChangeRecordId }) },
    responses: {
      200: json(
        z.object({ record: ChangeRecord.nullable() }),
        "One change record (`config-<changeId>` or `fix-<ticketId>`), or null when none was recorded",
      ),
    },
  }),
};

export function registerChangeRecordRoutes(
  app: OpenAPIHono<AuthEnv>,
  records: ChangeRecords,
  access: ProjectAccess,
): void {
  const readable = async (actor: ReturnType<typeof actorOf>, record: Record_ | null) =>
    record && (await access.canRead(actor, record.projectId)) ? record : null;

  app.openapi(routes.list, async (c) => {
    const actor = actorOf(c.get("identity"));
    const all = await records.listForSource(c.req.valid("param").projectId);
    const shown = await Promise.all(all.map((r) => readable(actor, r)));
    return c.json(
      shown.filter((r): r is Record_ => r !== null),
      200,
    );
  });

  app.openapi(routes.get, async (c) => {
    const { projectId, recordId } = c.req.valid("param");
    const record = await records.get(projectId, recordId);
    return c.json({ record: await readable(actorOf(c.get("identity")), record) }, 200);
  });
}

/** Listed in `api-routes.ts` (AI-145); absent when the change record store is not configured. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.changeRecords) registerChangeRecordRoutes(app, s.changeRecords, s.deps.projectAccess);
};
