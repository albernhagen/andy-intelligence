import { Project } from "@andy/contracts";
import { formatMicroUsd, type SpendView } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SpendByProviderView } from "../spend";
import type { Run, ToolDeps } from "./tool-deps";

/**
 * Spend caps settings (AI-249: M10.8), the same rules as `GET`/`PUT /api/projects/{id}/spend`
 * and the settings page (AI-40 parity): reading shows caps and spend so far; setting a project's
 * caps is Andy's, refused above the global caps, and logged in the config change log.
 */

const ProjectKey = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .pipe(Project.shape.key)
  .describe('Project key, e.g. "AI".');

/** The view with dollar amounts beside the micro-dollars, so a reader needn't convert. */
export function shown(project: string, v: SpendView, byProvider?: SpendByProviderView) {
  const usd = (n: number) => formatMicroUsd(n);
  return {
    project,
    globalCaps: { ...v.global.caps, source: v.global.source },
    projectCaps: v.project,
    effective: v.effective,
    effectiveUsd: Object.fromEntries(Object.entries(v.effective).map(([k, n]) => [k, usd(n)])),
    spent: v.spent ?? "unknown",
    spentUsd: v.spent
      ? {
          projectToday: usd(v.spent.project.dayMicroUsd),
          projectThisMonth: usd(v.spent.project.monthMicroUsd),
          allProjectsToday: usd(v.spent.global.dayMicroUsd),
          allProjectsThisMonth: usd(v.spent.global.monthMicroUsd),
        }
      : "unknown",
    // AI-1351: the web Spend panel's "This month: $X of $20" line, same figures.
    platform: v.platform,
    platformUsd: {
      thisMonth: v.platform.totalMicroUsd === null ? "unknown" : usd(v.platform.totalMicroUsd),
      target: usd(v.platform.targetMicroUsd),
      models: v.platform.modelsMicroUsd === null ? "unknown" : usd(v.platform.modelsMicroUsd),
      hosting:
        v.platform.hostingMicroUsd === null ? "not reported yet" : usd(v.platform.hostingMicroUsd),
    },
    ...(byProvider ? { byProvider } : {}),
  };
}

export function registerSpendTools(server: McpServer, deps: ToolDeps, run: Run): void {
  const spend = deps.spend;
  if (!spend) return;

  server.registerTool(
    "get_spend",
    {
      description:
        "A project's spend caps and what it spent: the global caps (code defaults until they can be edited), the project's own caps, the effective caps a paid call is checked against, spend today and this month for the project and all projects, the same split by provider (byProvider: project and global rows per provider; null when the spend ledger can't be read), and `platform` (AI-1351): this month's platform cost, model spend for all projects plus hosting as the cloud billing budget last reported it (null: not reported yet this month; the total is null while model spend is unknown), against the $20 a month target, as the Insights spend panel shows it. Spend reads \"unknown\" when the ledger can't be read, never zero. Amounts in micro-dollars (1 USD = 1,000,000), with dollar strings beside them.",
      inputSchema: { project: ProjectKey },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ project }) =>
      run(async () => {
        const id = project.toLowerCase();
        // AI-288: the per-provider figures from the same read as GET …/spend/providers.
        const [view, byProvider] = await Promise.all([spend.view(id), spend.byProvider(id)]);
        return shown(project, view, byProvider);
      }),
  );

  const global = deps.globalSpendCaps;
  if (!global) return;

  server.registerTool(
    "list_spend_cap_changes",
    {
      description:
        "The global spend caps' change log, newest first (at most 100): each change's id, the caps' before and after (diff, micro-dollars), who, when, why and status (applied or reverted). Andy only. A project's own caps changes are in list_settings_changes.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).optional().describe("At most this many (100)."),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    ({ limit }) => run(async () => ({ changes: await global.changeLog(deps.actor, limit) })),
  );

  server.registerTool(
    "revert_spend_cap_change",
    {
      description:
        "Reverts one applied global spend caps change (an id from list_spend_cap_changes): each cap it changed goes back to its before value, logged as a new change, and the original is marked reverted. Andy only. Refused when a later change touched the same caps, or the change was already reverted.",
      inputSchema: {
        change: z
          .string()
          .regex(/^[A-Za-z0-9-]{1,64}$/)
          .describe("The change's id."),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ change }) => run(async () => await global.revert(change, deps.actor)),
  );
}
