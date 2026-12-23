import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { BaselineRollouts, type ProjectBaselineStatus, type WorkTracker } from "@andy/contracts";
import { groupRollouts, type RolloutInput } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import { BASELINE_SOURCE } from "./github/registration";
import { ErrorBody, json } from "./github/route-schemas";
import type { RouteModule } from "./services";

/**
 * Platform files rollouts (AI-1057): one row per platform change across every managed project
 * the caller can read. Each project is read through the same `BaselineDriftService.read` as its
 * Platform files settings (cached 5 minutes per repo), so this stores nothing new. Shared by
 * `GET /api/baseline/rollouts` and MCP `baseline_status` without a project.
 */

type CanRead = (projectId: string) => Promise<boolean>;

const ERROR_MAX = 300;
/** Projects one rollouts read checks, in list order (ADR-0028); the rest show as not checked. */
export const ROLLOUT_PROJECTS_MAX = 10;

export class BaselineRolloutsReader {
  constructor(
    private readonly tracker: Pick<WorkTracker, "listProjects">,
    private readonly drift: {
      read(projectId: string, opts?: { refresh?: boolean }): Promise<ProjectBaselineStatus>;
    },
    private readonly sourceRepo: string = BASELINE_SOURCE,
  ) {}

  /**
   * The rollouts over the enabled managed projects `canRead` allows, checked before any read: a
   * project the caller can't read is never read, listed or counted. At most
   * `ROLLOUT_PROJECTS_MAX` are read; the rest show as not checked.
   */
  async read(canRead: CanRead, opts: { refresh?: boolean } = {}): Promise<BaselineRollouts> {
    const src = this.sourceRepo.toLowerCase();
    const managed = (await this.tracker.listProjects()).filter(
      (p) => p.enabled && p.repos.some((r) => r.toLowerCase() !== src),
    );
    const readable = [];
    for (const p of managed) if (await canRead(p.id)) readable.push(p);
    const inputs = await Promise.all(
      readable.map(async (p, i): Promise<RolloutInput> => {
        const base = { projectId: p.id, name: p.name };
        if (i >= ROLLOUT_PROJECTS_MAX)
          return {
            ...base,
            status: null,
            error: `only the first ${ROLLOUT_PROJECTS_MAX} managed projects are checked`,
          };
        try {
          return { ...base, status: await this.drift.read(p.id, opts), error: null };
        } catch (err) {
          const error = (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX);
          return { ...base, status: null, error: `couldn't read it: ${error}` };
        }
      }),
    );
    // No code host: every read says so, and there is nothing to group.
    if (inputs.some((i) => i.status?.connected === false))
      return { connected: false, rollouts: [] };
    return { connected: true, rollouts: groupRollouts(inputs) };
  }
}

const routes = {
  read: createRoute({
    security: [{ bearer: [] }],
    method: "get",
    path: "/api/baseline/rollouts",
    request: { query: z.object({ refresh: z.enum(["true", "false"]).optional() }) },
    responses: {
      200: json(BaselineRollouts, "Each platform change and every readable project's state in it"),
      400: json(ErrorBody, "Invalid request"),
    },
  }),
};

export function registerBaselineRolloutRoutes(
  app: OpenAPIHono<AuthEnv>,
  reader: BaselineRolloutsReader,
  canRead: (actor: ReturnType<typeof actorOf>, projectId: string) => Promise<boolean>,
): void {
  app.openapi(routes.read, async (c) => {
    const actor = actorOf(c.get("identity"));
    return c.json(
      await reader.read((id) => canRead(actor, id), {
        refresh: c.req.valid("query").refresh === "true",
      }),
      200,
    );
  });
}

/** Listed in `api-routes.ts`. */
export const apiRoutes: RouteModule = (app, s) =>
  registerBaselineRolloutRoutes(
    app,
    new BaselineRolloutsReader(s.tracker, s.baselineDrift),
    (actor, id) => s.deps.projectAccess.canRead(actor, id),
  );
