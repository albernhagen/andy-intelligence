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
import { limitedError } from "./settings-retry";
import { liveRequiredChecks } from "./settings-checks";
import { MAX_ROLLOUT_REPOS, type RepoRollout, type SettingsRollout } from "./settings-rollout";

/** A repo GitHub's API limit kept unread during a queued retry (AI-966). */
type Limited = { limitedRepo: string; error: string };

function retryLog(severity: "INFO" | "ERROR", message: string, fields: object) {
  console.log(JSON.stringify({ severity, message, component: "settings-rollout", ...fields }));
}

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
    private readonly rollout: Pick<
      SettingsRollout,
      "applyRecorded" | "retryLater" | "retryUpdateOpened"
    > | null,
  ) {}

  /**
   * AI-966: a retry queued after GitHub's API limit stopped an apply (AI-1285: or after it ran
   * out of time, or try 1 queued by a managed repo's merged update PR): every repo of the project
   * (but the source, at most `MAX_ROLLOUT_REPOS`, side by side) gets Apply settings again, as try
   * `attempt`; one with an open update PR gets that PR's retired-check step instead (AI-1409). A
   * repo still limited queues the next try; success closes the project's Needs-you ticket. A repo GitHub's limit keeps unread queues the next try
   * too, or goes on the Needs-you ticket when no try is left. Never throws.
   */
  async retry(projectId: string, attempt: number): Promise<RepoRollout[]> {
    const rollout = this.rollout;
    const codeHost = this.codeHost;
    if (!codeHost || !rollout) return [];
    try {
      const project = await this.tracker.getProject(projectId);
      if (!project) return [];
      const repos = project.repos
        .filter((r) => r.toLowerCase() !== BASELINE_SOURCE.toLowerCase())
        .slice(0, MAX_ROLLOUT_REPOS);
      const results = await Promise.all(
        repos.map(async (repo): Promise<RepoRollout | Limited | null> => {
          try {
            const target = await codeHost.getRepo(repo);
            if (!target) return null;
            // An open update PR's merge applies the settings (AI-577) and needs its own checks
            // kept, so it isn't applied here (as `afterUpdateClosed`). AI-1409: the step that ran
            // when it opened runs again instead, for the newest open one; a merged or closed one
            // gets nothing of its own.
            const open = await codeHost.listOpenPullRequests(target.fullName, "baseline/update-");
            if (open === null) return null;
            const [newest] = open;
            if (newest)
              return await rollout.retryUpdateOpened(
                target.fullName,
                target.defaultBranch,
                newest.branch,
                attempt,
              );
            return await rollout.applyRecorded(target.fullName, target.defaultBranch, attempt);
          } catch (err) {
            retryLog("ERROR", "settings retry: repo not read", { repo, error: String(err) });
            const error = err instanceof Error ? err.message : String(err);
            return limitedError(err) ? { limitedRepo: repo, error } : null;
          }
        }),
      );
      const limited = results.filter((r): r is Limited => r !== null && "limitedRepo" in r);
      // With no try left (or the queue refusing it), the limited repos go to Andy's Needs-you.
      if (limited.length > 0)
        await rollout.retryLater(
          projectId,
          attempt,
          limited.map((l) => ({ repo: l.limitedRepo, error: l.error })),
        );
      return results.filter((r): r is RepoRollout => r !== null && !("limitedRepo" in r));
    } catch (err) {
      retryLog("ERROR", "settings retry failed", { projectId, error: String(err) });
      return [];
    }
  }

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
