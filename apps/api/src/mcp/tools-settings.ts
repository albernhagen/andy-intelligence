import { Project, WorkTrackerError, checksRunOf, e2eCommandWarning } from "@andy/contracts";
import {
  DomainError,
  MERGE_MODE_RISK,
  MERGE_MODE_TEXT,
  alertIdentityInUse,
  autoPlanHold,
  effectiveMergeMode,
  suggestedMergeMode,
  toleranceOf,
  toleranceText,
} from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  SETTINGS,
  SETTINGS_TEXT,
  autonomyView,
  availableSettings,
  type SettingDef,
  type SettingName,
} from "./settings-catalog";
import type { ToolDeps } from "./tool-deps";

/**
 * Every per-project setting the settings page shows (AI-46), read with `get_project_settings`,
 * and every setting the web sets, changed with one `set_setting` (AI-780, ADR-0278; the catalog
 * is `settings-catalog.ts`). Builds is read here and set only in the app (ADR-0063).
 */

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

const ProjectKey = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .pipe(Project.shape.key)
  .describe('Project key, e.g. "AI". Call `status` with no ticket to list projects.');

const SettingsInput = { project: ProjectKey };

/** The project's switches as MCP shows them; identity fields only to say which project it is. */
export const settingsOf = (p: Project) => ({
  project: p.key,
  name: p.name,
  // AI-776 (ADR-0277): the Autonomy level its switches match, or custom with the nearest one.
  autonomy: autonomyView(p),
  buildEnabled: p.buildEnabled,
  buildEnabledBy: p.buildEnabledBy,
  buildEnabledAt: p.buildEnabledAt,
  autoBuild: p.autoBuild,
  autoRefine: p.autoRefine,
  autoBump: p.autoBump,
  autoCatchUp: p.autoCatchUp,
  // AI-717: Autopilot decides routine Needs-you items on its own.
  autopilot: p.autopilot,
  // AI-546: the switch, and the inbox's notice when the daily cap held drafts back.
  autoPlan: p.autoPlan,
  autoPlanHold: autoPlanHold(p, new Date()),
  // AI-588: the weekly system review switches per type.
  systemReviews: p.systemReviews,
  dailyQuestionCap: p.dailyQuestionCap,
  // ADR-0124, ADR-0134: the saved mode (null: none, so the gate merges nothing) and the one
  // ADR-0124's mapping suggests until one is saved.
  mergeMode: p.mergeMode,
  suggestedMergeMode: p.mergeMode === null ? suggestedMergeMode(p) : null,
  // AI-1466: which PRs merge without Andy under the mode in force, and the risk that accepts.
  mergeModeText: MERGE_MODE_TEXT[effectiveMergeMode(p)],
  mergeModeRisk: MERGE_MODE_RISK[effectiveMergeMode(p)],
  runsAtOnce: p.runsAtOnce,
  parallelBuilds: p.parallelBuilds,
  epicRunsAtOnce: p.epicRunsAtOnce,
  // AI-1061: who gets a freed slot first when slots across projects are short.
  dispatchPriority: p.dispatchPriority,
  paused: p.paused,
  milestonesInOrder: p.milestonesInOrder,
  // AI-725: the largest ticket size auto-build starts; null: any. AI-1015: the Tolerance's size.
  autoBuildMaxSize: p.autoBuildMaxSize,
  // AI-1015: the Tolerance, as one line ("Size up to M"); AI-1369: size is its only part.
  tolerance: toleranceText(toleranceOf(p)),
  defaultWorker: p.defaultWorker,
  emailNotifications: p.emailNotifications,
  environments: p.environments,
  deployKind: p.deployKind,
  // AI-1517: used only while the deploy kind is own-workflow.
  deployWorkflow: p.deployWorkflow,
  deployUrl: p.deployUrl,
  // AI-1347: the service account whose alert pushes open tickets. AI-1375: null, the default for
  // the prod GCP project; "off", none. In use: the one the alert route checks, null: none.
  alertIdentity: p.alertIdentity,
  alertIdentityInUse: alertIdentityInUse(p),
  // AI-670: the project's own check commands ([] = none set) and what tasks run. AI-685: where
  // those come from: own, detected (from the repo's root files, until the owner saves their own)
  // or default (nothing detected, or the repo couldn't be read).
  checkCommands: p.checkCommands,
  checksRun: checksRunOf(p).commands,
  checksSource: checksRunOf(p).source,
  // AI-856: the integrator's e2e command ("" = none) and the project warning while it is empty.
  e2eCommand: p.e2eCommand,
  e2eWarning: e2eCommandWarning(p),
  // AI-393: when the logo last changed, null for the default mark; `get_project_logo` reads it.
  logoUpdatedAt: p.logoUpdatedAt,
  lastDispatch: p.lastDispatch,
});

export function registerSettingsTools(server: McpServer, deps: ToolDeps, run: Run): void {
  server.registerTool(
    "get_project_settings",
    {
      description:
        "Reads every setting of one project: its Autonomy level (autonomy: `level` manual, automatic, autopilot or custom, `basedOn` the nearest level, `differs` the switches that differ from it, `label`; set_setting `autonomy` sets it), Builds (buildEnabled, with who turned it on or off and when; set only in the app), auto-build, plan approval, auto-refine, questions per day, merge mode (mergeMode: who merges PRs; null until one is saved, and then nothing merges without Andy; suggestedMergeMode while unset; mergeModeText and mergeModeRisk say which PRs merge without Andy and the risk that accepts), agent tasks at once (runsAtOnce), parallel builds (parallelBuilds), runs at once per epic (epicRunsAtOnce), project priority (dispatchPriority: high, normal or low; who gets a freed agent task slot first when slots across projects are short), paused, milestones in order (milestonesInOrder), the Tolerance (AI-1015: `tolerance` as one line, such as \"Size up to M\"; its only part autoBuildMaxSize, the largest ticket auto-build starts on its own, null: any), default worker, Runs on (`executor`: actions or local), email notifications (sent only once email is configured: set_setting `emailNotifications` says), release environments (prod-only or dev-and-prod; read only when deployKind is cloud-run), deploy kind (deployKind: none, cloud-run or own-workflow; for own-workflow, deployWorkflow is the workflow file it deploys with and deployUrl its live URL, null: no health check), alert identity (alertIdentity: the service account whose production alert pushes open bug tickets; null: the default for the prod GCP project, `off`: none; alertIdentityInUse: the one checked, null: none), Agent checks (checkCommands, the owner's own, [] when none; checksRun, what tasks run; checksSource: own, detected from the repo's root files at a task start, or default), when the logo last changed (logoUpdatedAt, null for the default mark; get_project_logo reads it), the weekly system review switches (systemReviews: architecture, design, product, audit), and auto-build's last decision (lastDispatch: why it is idle, or what it did). `set_setting` changes each one except Builds.",
      inputSchema: SettingsInput,
      annotations: { readOnlyHint: true },
    },
    ({ project }) =>
      run(async () => {
        const found = await deps.tracker.getProject(project.toLowerCase());
        if (!found) throw new WorkTrackerError("not_found", `project ${project} not found`);
        return settingsOf(found);
      }),
  );

  // AI-780 (ADR-0278): one tool for every setting; each entry keeps its old tool's checks.
  server.registerTool(
    "set_setting",
    {
      description: `Changes one setting by name, as its control on the web settings pages does, with the same checks: only Andy, merge mode (and an Autonomy level's merge mode) only tightens here, spend caps stay under the global ones. A project setting needs \`project\`; a global one takes none; a routing setting is global without it and the project's own with it. Logged in the settings changes (\`reason\` is kept there), revertable with revert_settings_change. Refused, with the valid names or values, when \`setting\` or \`value\` is not valid. Project settings read back with get_project_settings; routing with get_routing; spend with get_spend; platform files with get_baseline_config. Builds is set only in the app. Settings:\n${SETTINGS_TEXT}`,
      inputSchema: {
        setting: z.string().min(1).max(60).describe("The setting's name, from the list above."),
        value: z.unknown().optional().describe("The new value, as the setting's Value line says."),
        project: ProjectKey.optional().describe(
          'Project key, e.g. "AI". Required for a project setting; left out for a global one.',
        ),
        reason: z.string().max(500).optional().describe("Why; kept in the settings changes."),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ setting, value, project, reason }) =>
      run(async () => {
        const names = availableSettings(deps);
        if (!(names as string[]).includes(setting)) {
          throw new DomainError("invalid_field", `unknown setting "${setting}"`, [
            `valid settings: ${names.join(", ")}`,
          ]);
        }
        const def: SettingDef = SETTINGS[setting as SettingName];
        if (def.scope === "project" && !project) {
          throw new DomainError("invalid_field", `${setting} is a project setting`, [
            "give `project`",
          ]);
        }
        if (def.scope === "global" && project) {
          throw new DomainError("invalid_field", `${setting} is a global setting`, [
            "leave out `project`",
          ]);
        }
        const parsed = def.value.safeParse(value);
        if (!parsed.success) {
          throw new DomainError("invalid_field", `invalid value for ${setting}`, [
            ...parsed.error.issues.map((i) =>
              i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message,
            ),
            `valid values: ${def.value.description ?? "see the tool description"}`,
          ]);
        }
        return def.apply(
          { deps, projectId: project ? project.toLowerCase() : null, reason },
          parsed.data as never,
        );
      }),
  );
}
