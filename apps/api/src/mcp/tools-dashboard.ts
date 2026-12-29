import {
  AcceptToleranceLimit,
  DASHBOARD_DEFAULT_WEEKS,
  DASHBOARD_MAX_WEEKS,
  Project,
} from "@andy/contracts";
import { FACTORY_CI_FIRST_TRY_TARGET, ToleranceReview, dashboardWindow } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Run, ToolDeps } from "./tool-deps";

/**
 * Dashboards and DORA metrics over MCP (AI-295: Parity). `dashboard` reads through the same
 * readers as the Dashboards routes: GET /api/dashboard without a project; with one,
 * GET /api/projects/:id/dashboard and GET /api/projects/:id/dora together. Read-only.
 * `tolerance_review` and `accept_tolerance_limit` are the tolerance limits review (AI-1250), the
 * same reads and write as GET /api/tolerance-review and POST /api/tolerance-review/accept.
 */
export function registerDashboardTools(
  server: McpServer,
  deps: Pick<ToolDeps, "dashboard" | "dora" | "now" | "projectAccess" | "actor" | "tracker">,
  run: Run,
): void {
  const { dashboard, dora } = deps;
  if (!dashboard || !dora) return;
  const now = deps.now ?? (() => new Date());
  server.registerTool(
    "dashboard",
    {
      description:
        "The Dashboards page's figures, computed on request. Without `project`: delivery (tickets by stage per week, lead time, rework, CI green on first try, review blockers) and cost per week (per step and size; `cappedTurns`: chat turns cut off at their output cap), summed across projects and then per project; `usage`: GitHub calls (`codeHostCalls`) and agent task minutes per UTC day for the last 14 days, and `platformUsage`, calls made for no project. With `project`: that project's delivery, cost, costliest agent tasks and `usage`, plus its DORA metrics over 30 and 90 days (deploy frequency, lead time, change failure rate, time to restore). Both answers carry `factory`, whether the factory is getting better: 12 weekly values and a direction (better, flat or worse) for CI green on first try, review blockers, rework, failed agent tasks and cost per Done ticket (each figure's `target`: null except CI green on first try, whose target is " +
        FACTORY_CI_FIRST_TRY_TARGET +
        " with `met` saying whether its latest value reaches it, as on the web), failed tasks by cause, and improvements merged in the last 60 days with their verdicts. Both also carry `scorers`, the scorer pass rates as on Insights → Metrics: per scorer and step, one entry per week lined up with `weeks` (`graded`, `passed`, `rate`; `rate` null in a week with no grades), and the failed grades, newest first, with the agent task each graded (`runId`); `partial` lists `scorers` when the read of ended agent tasks reached its cap. Read-only.",
      inputSchema: {
        project: z
          .string()
          .transform((k) => k.trim().toUpperCase())
          .pipe(Project.shape.key)
          .optional()
          .describe('Project key, e.g. "AI". Omit for every project.'),
        weeks: z
          .number()
          .int()
          .min(1)
          .max(DASHBOARD_MAX_WEEKS)
          .optional()
          .describe(
            `UTC weeks covered, Monday first, the last ending now: 1 to ${DASHBOARD_MAX_WEEKS}. Default ${DASHBOARD_DEFAULT_WEEKS}.`,
          ),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project, weeks }) =>
      run(async () => {
        const window = dashboardWindow(now(), weeks);
        if (!project) {
          return dashboard.all(
            window,
            (id) => deps.projectAccess.canRead(deps.actor, id),
            deps.actor,
          );
        }
        const projectId = project.toLowerCase();
        const [delivery, metrics] = await Promise.all([
          dashboard.project(projectId, window),
          dora.report(projectId),
        ]);
        return { dashboard: delivery, dora: metrics };
      }),
  );
  const review = new ToleranceReview({ tracker: deps.tracker, dashboard, now });
  const canRead = (id: string) => deps.projectAccess.canRead(deps.actor, id);
  server.registerTool(
    "tolerance_review",
    {
      description:
        "The tolerance limits review, as on Insights: for each of the four weekly outcome limits the Tolerance guard drops on (clean merge share, fix tasks per PR, post-deploy failures, reverts), over the last 12 finished UTC weeks of every project you can read: weeks with a value (a partial or capped read has none), weeks that crossed it and in which projects, the Tolerance drops it caused and how many Andy restored, and, once it has `minWeeks` weeks with a value, a recommendation to keep it or change it to `limit`. Read-only: nothing changes until Andy accepts.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => run(async () => (await review.read(canRead, deps.actor)).review),
  );
  server.registerTool(
    "accept_tolerance_limit",
    {
      description:
        "Accept one limit's recommendation from `tolerance_review`: changes only that limit to the recommended `limit`, on every project the review covered whose limit is tighter (a looser one is never tightened). Needs change_project_settings on each; refused, changing nothing, when a fresh review no longer recommends that change or the review is partial (capped, so some projects were left out).",
      inputSchema: AcceptToleranceLimit.shape,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ outcome, limit }) => run(() => review.accept(outcome, limit, deps.actor, canRead)),
  );
}
