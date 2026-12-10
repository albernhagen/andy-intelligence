import { createRoute, type OpenAPIHono } from "@hono/zod-openapi";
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
import { ErrorBody, json, ProjectParams } from "./route-schemas";
import { liveRequiredChecks, type SettingsRollout } from "./settings-rollout";

/**
 * AI-694: "Apply settings" on Settings → Platform files and MCP `apply_baseline_settings`. The App
 * applies the platform GitHub settings to one of the project's repos for the version its
 * `.andy/baseline.json` records, the same apply that follows an update PR's merge (AI-577). It
 * retries one the merge's webhook couldn't finish (its 10 s ran out, or a 403), with no command
 * for Andy to run. Owner only.
 */
export class BaselineSettingsService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly codeHost: Pick<CodeHost, "getRepo" | "listOpenPullRequests"> | null,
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
      throw new DomainError(
        "invalid_repo",
        "the App never writes the platform source repo's settings",
      );
    if (!this.codeHost || !this.rollout)
      throw new DomainError("code_host_unavailable", "GitHub isn't connected");
    const target = await this.codeHost.getRepo(repo);
    if (!target)
      throw new DomainError("code_host_unavailable", `the App isn't installed on ${repo}`);
    const out = await this.rollout.applyRecorded(target.fullName, target.defaultBranch);
    if (!out) throw new DomainError("invalid_repo", `${repo} isn't a managed project repo`);
    if (out.result === "over_cap") throw new DomainError("code_host_unavailable", out.error);
    if (out.result === "applied")
      return {
        repo: out.repo,
        result: out.result,
        error: null,
        ticket: null,
        changed: out.changed ?? [],
        requiredChecks: liveRequiredChecks(out.sections),
        closedTicket: out.closedTicket ?? null,
      };
    return {
      repo: out.repo,
      result: out.result,
      error: out.error,
      ticket: out.ticket ?? null,
      changed: [],
      requiredChecks: out.result === "incomplete" ? liveRequiredChecks(out.sections) : null,
      closedTicket: null,
    };
  }

  /**
   * AI-694: an update PR closed unmerged. When it opened it may have required checks only its
   * workflows run (`beforeUpdateMerge` fails closed), which would hold every other PR. Unless a
   * newer update PR is open (AI-633 opens it before closing this one, and it needs those
   * checks), the recorded version's settings are applied again. Never throws.
   */
  async afterUpdateClosed(repo: string): Promise<unknown> {
    try {
      if (!this.codeHost || !this.rollout) return null;
      const target = await this.codeHost.getRepo(repo);
      if (!target) return null;
      const open = await this.codeHost.listOpenPullRequests(target.fullName, "baseline/update-");
      if (open === null || open.length > 0) return null;
      return await this.rollout.applyRecorded(target.fullName, target.defaultBranch);
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "ERROR",
          message: "update-close restore failed",
          repo,
          error: String(err),
        }),
      );
      return null;
    }
  }
}

const applyRoute = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/baseline/settings",
  request: {
    params: ProjectParams,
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
