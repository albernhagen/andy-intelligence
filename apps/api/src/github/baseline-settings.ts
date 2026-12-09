import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  BaselineSettingsResult,
  OpenBaselineUpdate,
  notFound,
  type CodeHost,
  type EventActor,
  type WorkTracker,
} from "@andy/contracts";
import { DomainError, requireCan } from "@andy/domain";
import { actorOf, type AuthEnv } from "../auth";
import type { RouteModule } from "../services";
import { BASELINE_SOURCE } from "./registration";
import type { SettingsRollout } from "./settings-rollout";

/**
 * AI-694: "Apply settings" on Settings → Baseline and MCP `apply_baseline_settings`. The App
 * applies the baseline GitHub settings to one of the project's repos for the version its
 * `.andy/baseline.json` records, the same apply that follows an update PR's merge (AI-577). It
 * retries one the merge's webhook couldn't finish (its 10 s ran out, or a 403), with no command
 * for Andy to run. Owner only.
 */
export class BaselineSettingsService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly codeHost: Pick<CodeHost, "getRepo"> | null,
    /** The rollout this apply uses; null when GitHub isn't connected. */
    private readonly rollout: Pick<SettingsRollout, "applyRecorded"> | null,
  ) {}

  async apply(
    projectId: string,
    repoName: string,
    actor: EventActor,
  ): Promise<BaselineSettingsResult> {
    requireCan(actor, "update_baseline", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const repo = project.repos.find((r) => r.toLowerCase() === repoName.toLowerCase());
    if (!repo)
      throw new DomainError("invalid_repo", `${repoName} is not one of this project's repos`);
    if (repo.toLowerCase() === BASELINE_SOURCE.toLowerCase())
      throw new DomainError("invalid_repo", "the App never writes the baseline source's settings");
    if (!this.codeHost || !this.rollout)
      throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    const target = await this.codeHost.getRepo(repo);
    if (!target)
      throw new DomainError("code_host_unavailable", `the App isn't installed on ${repo}`);
    const out = await this.rollout.applyRecorded(target.fullName, target.defaultBranch);
    if (!out) throw new DomainError("invalid_repo", `${repo} isn't a managed project repo`);
    if (out.result === "over_cap") throw new DomainError("code_host_unavailable", out.error);
    return {
      repo: out.repo,
      result: out.result,
      error: out.result === "applied" ? null : out.error,
      ticket: out.result === "applied" ? null : (out.ticket ?? null),
    };
  }
}

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});

const applyRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/baseline/settings",
  request: {
    params: z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) }),
    body: { content: { "application/json": { schema: OpenBaselineUpdate } }, required: true },
  },
  responses: {
    200: json(BaselineSettingsResult, "What the apply did; a failure is on the Needs-you ticket"),
    400: json(ErrorBody, "Invalid request"),
    403: json(ErrorBody, "Owner only"),
    404: json(ErrorBody, "Not found"),
    422: json(ErrorBody, "Not one of the project's managed repos"),
    503: json(ErrorBody, "GitHub isn't connected"),
  },
});

export function registerBaselineSettingsRoutes(
  app: OpenAPIHono<AuthEnv>,
  service: BaselineSettingsService,
): void {
  app.openapi(applyRoute, async (c) =>
    c.json(
      await service.apply(
        c.req.valid("param").projectId,
        c.req.valid("json").repo,
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerBaselineSettingsRoutes(app, s.baselineSettings);
