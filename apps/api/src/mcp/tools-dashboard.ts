import { DASHBOARD_DEFAULT_WEEKS, DASHBOARD_MAX_WEEKS, Project } from "@andy/contracts";
import { FACTORY_CI_FIRST_TRY_TARGET, dashboardWindow } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Run, ToolDeps } from "./tool-deps";

/**
 * Dashboards and DORA metrics over MCP (AI-295: Parity). `dashboard` reads through the same
 * readers as the Dashboards routes: GET /api/dashboard without a project; with one,
 * GET /api/projects/:id/dashboard and GET /api/projects/:id/dora together. Read-only.
 */
export function registerDashboardTools(
  server: McpServer,
  deps: Pick<ToolDeps, "dashboard" | "dora" | "now" | "projectAccess" | "actor">,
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
}
