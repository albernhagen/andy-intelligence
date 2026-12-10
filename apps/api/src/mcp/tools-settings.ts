import {
  CHECK_COMMAND_LIMITS,
  CheckCommands,
  DEFAULT_CHECK_COMMANDS,
  DeployKind,
  ProjectAutonomy,
  checkCommandsOf,
  LIVE_WEEKLY_REVIEW_TYPES,
  EnvironmentPolicy,
  MergeMode,
  Project,
  Size,
  WEEKLY_REVIEW_TYPES,
  WeeklyReviewType,
  WorkTrackerError,
} from "@andy/contracts";
import {
  AUTONOMY_ALWAYS_YOURS,
  AUTONOMY_LEVELS,
  AUTONOMY_SWITCHES,
  AUTONOMY_TEXT,
  MERGE_MODE_TEXT,
  autonomyLabel,
  autonomyOf,
  autoPlanHold,
  effectiveMergeMode,
  suggestedMergeMode,
} from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ToolDeps } from "./tools";

/**
 * Every per-project setting the settings page shows (AI-46), and their setters (environment policy
 * AI-160, deploy kind AI-387, ...). Builds is read here and set only in the app (ADR-0063).
 */

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

const SettingsInput = {
  project: z
    .string()
    .transform((k) => k.trim().toUpperCase())
    .pipe(Project.shape.key)
    .describe('Project key, e.g. "AI". Call `status` with no ticket to list projects.'),
};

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
  planApproval: p.planApproval,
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
  runsAtOnce: p.runsAtOnce,
  paused: p.paused,
  milestonesInOrder: p.milestonesInOrder,
  // AI-725: the largest ticket size auto-build starts; null: any.
  autoBuildMaxSize: p.autoBuildMaxSize,
  defaultWorker: p.defaultWorker,
  executor: p.executor,
  emailNotifications: p.emailNotifications,
  environments: p.environments,
  deployKind: p.deployKind,
  // AI-670: the project's own check commands ([] = the default ones) and what tasks run.
  checkCommands: p.checkCommands,
  checksRun: checkCommandsOf(p),
  // AI-393: when the logo last changed, null for the default mark; `get_project_logo` reads it.
  logoUpdatedAt: p.logoUpdatedAt,
  lastDispatch: p.lastDispatch,
});

/** The level as the settings page shows it: its name, what it differs in, what each level does. */
function autonomyView(p: Project) {
  const state = autonomyOf(p);
  return { ...state, label: autonomyLabel(state) };
}

/** What each level does, for `set_autonomy`'s description: one source with the settings page. */
const AUTONOMY_LEVELS_TEXT = AUTONOMY_LEVELS.map((level) => {
  const t = AUTONOMY_TEXT[level];
  const s = AUTONOMY_SWITCHES[level];
  return `${level} (${t.label}): ${t.runs} ${t.yours} Sets ${Object.entries(s)
    .map(([k, v]) => `${k} ${String(v)}`)
    .join(", ")}.`;
}).join(" ");

const AutonomyInput = {
  project: SettingsInput.project,
  level: ProjectAutonomy.describe("manual, automatic or autopilot."),
};

const EnvironmentsInput = {
  project: SettingsInput.project,
  environments: EnvironmentPolicy.describe(
    "prod-only (default): one prod environment plus PR previews. dev-and-prod: releases go to dev first, then are promoted to prod.",
  ),
};

// AI-387: how a project ships (ADR-0114). Not a Deployment record's kind (deploy/promote/rollback).
const DeployKindInput = {
  project: SettingsInput.project,
  deployKind: DeployKind.describe(
    "none (default): the project does not deploy. cloud-run: it ships to Cloud Run on GCP, and its environments setting applies.",
  ),
};

// AI-292: the settings page's "Questions per day"; the same limits as PATCH /api/projects/{id}.
const DailyQuestionCapInput = {
  project: SettingsInput.project,
  dailyQuestionCap: Project.shape.dailyQuestionCap
    .unwrap()
    .describe(
      "How many questions refine may ask in this project per rolling 24 hours (0 to 50, default 5); extra ones become assumptions. 0: refine asks none.",
    ),
};

// AI-670 (ADR-0240): the settings page's "Agent checks".
const CheckCommandsInput = {
  project: SettingsInput.project,
  commands: CheckCommands.describe(
    `The commands build, fix and update-from-main tasks run as the project's checks, in order, e.g. ["go vet ./...", "go test ./..."]. At most ${CHECK_COMMAND_LIMITS.commands}, each up to ${CHECK_COMMAND_LIMITS.chars} characters of letters, digits, spaces and . _ / : = @ + , - (one command each: no ; | & $ quotes, brackets or redirects). [] goes back to the default: ${DEFAULT_CHECK_COMMANDS.join(", ")}.`,
  ),
};

// AI-482: the settings page's "Milestones in order" switch.
const MilestonesInOrderInput = {
  project: SettingsInput.project,
  enabled: z
    .boolean()
    .describe(
      "true: refine and build start only tickets of the first approved milestone that isn't done (roadmap order), or with no milestone. false (default): every approved milestone's tickets may start.",
    ),
};

// AI-725: the settings page's "Largest auto-build size" picker.
const AutoBuildSizeInput = {
  project: SettingsInput.project,
  maxSize: Size.nullable().describe(
    'The largest ticket size auto-build starts: "S" (S only), "M" (S and M) or "L" (any sized ticket). A larger Ready ticket, or one with no size, waits for Andy to start it by hand, and its status line says so. null (default): any size, sized or not.',
  ),
};

const SystemReviewInput = {
  project: SettingsInput.project,
  type: WeeklyReviewType.describe(
    `The review type. Runs weekly today: ${LIVE_WEEKLY_REVIEW_TYPES.join(", ")}. Not yet (runs once its procedure ships): ${
      WEEKLY_REVIEW_TYPES.filter((t) => !LIVE_WEEKLY_REVIEW_TYPES.includes(t)).join(", ") || "none"
    }.`,
  ),
  enabled: z.boolean().describe("true: the weekly review of this type runs on this project."),
};

const MergeModeInput = {
  project: SettingsInput.project,
  mode: MergeMode.describe(
    `Strictest first. ${MergeMode.options.map((m) => `${m}: ${MERGE_MODE_TEXT[m]}`).join(" ")}`,
  ),
};

export function registerSettingsTools(
  server: McpServer,
  deps: Pick<ToolDeps, "tracker" | "projects" | "actor" | "email">,
  run: Run,
): void {
  server.registerTool(
    "get_project_settings",
    {
      description:
        "Reads every setting of one project: its Autonomy level (autonomy: `level` manual, automatic, autopilot or custom, `basedOn` the nearest level, `differs` the switches that differ from it, `label`; set_autonomy sets it), Builds (buildEnabled, with who turned it on or off and when; set only in the app), auto-build, plan approval, auto-refine, questions per day, merge mode (mergeMode: who merges PRs; null until one is saved, and then nothing merges without Andy; suggestedMergeMode while unset), agent tasks at once (runsAtOnce), paused, milestones in order (milestonesInOrder), the largest ticket size auto-build starts (autoBuildMaxSize, null: any), default worker, Runs on (`executor`: actions or local), email notifications (sent only once email is configured: set_email_notifications says), release environments (prod-only or dev-and-prod; read only when deployKind is cloud-run), deploy kind (deployKind: none or cloud-run), when the logo last changed (logoUpdatedAt, null for the default mark; get_project_logo reads it), the weekly system review switches (systemReviews: architecture, design, product), and auto-build's last decision (lastDispatch: why it is idle, or what it did). Each setting has its own set_* tool except Builds.",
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

  // AI-588: a weekly system review switch; same rule as PATCH /api/projects/{id} (AI-40 parity).
  // AI-776 (ADR-0277): one level sets every automation switch; merge mode only tightens here.
  server.registerTool(
    "set_autonomy",
    {
      description: `Puts a project on an Autonomy level: how much runs without Andy. Least hands-off first: ${AUTONOMY_LEVELS_TEXT} ${AUTONOMY_ALWAYS_YOURS} Every switch is written in one settings change, so one revert_settings_change undoes it. With Builds off, auto-build stays off until Builds is turned on in the app. Over MCP a level whose merge mode is looser than the one in force is refused (ADR-0124): pick it on the settings page. get_project_settings \`autonomy\` reads the level (custom when a switch was changed on its own, with \`basedOn\` and \`differs\`). Only Andy.`,
      inputSchema: AutonomyInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, level }) =>
      run(async () => {
        const updated = await deps.projects.setAutonomy(
          project.toLowerCase(),
          level,
          { actor: deps.actor, email: deps.email },
          { onlyTighten: true },
        );
        return { project: updated.key, autonomy: autonomyView(updated) };
      }),
  );

  server.registerTool(
    "set_system_review",
    {
      description:
        "Turns one weekly system review type on or off for a project (AI-588; every type on by default, for this project and every managed one). On: a read-only agent task reviews the repo once a week (architecture: code against its architecture docs, ADRs and agent rules) and its findings land in the system review record; at most 2 starts per type per week. Only Andy. Logged in the config change log.",
      inputSchema: SystemReviewInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, type, enabled }) =>
      run(async () => {
        const id = project.toLowerCase();
        const found = await deps.tracker.getProject(id);
        if (!found) throw new WorkTrackerError("not_found", `project ${project} not found`);
        const updated = await deps.projects.update(
          id,
          { systemReviews: { ...found.systemReviews, [type]: enabled } },
          { actor: deps.actor, email: deps.email },
        );
        return { project: updated.key, systemReviews: updated.systemReviews };
      }),
  );

  // AI-160: the release environment policy; same rule as PATCH /api/projects/{id} (AI-40 parity).
  server.registerTool(
    "set_environments",
    {
      description:
        "Sets a project's release environments: prod-only (default; one prod environment plus PR previews) or dev-and-prod (dev first, then a promote to prod). Only Andy. Merges deploy to the first environment (dev, or prod when prod-only), where Verifying checks them; promote needs dev-and-prod. Logged in the config change log.",
      inputSchema: EnvironmentsInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, environments }) =>
      run(async () => {
        const updated = await deps.projects.update(
          project.toLowerCase(),
          { environments },
          { actor: deps.actor, email: deps.email },
        );
        return { project: updated.key, environments: updated.environments };
      }),
  );

  // AI-387: the deploy kind; same rule as PATCH /api/projects/{id} (AI-40 parity).
  server.registerTool(
    "set_deploy_kind",
    {
      description:
        "Sets how a project ships: none (default; it does not deploy) or cloud-run (Cloud Run on GCP). The environments setting is read only while it is cloud-run. cloud-run turns on the Verifying stage (a post-deploy check after each deploy) and promote or rollback; the project's deploy.yml and release.yml must report to the control plane (the platform files add them). Only Andy. Logged in the config change log.",
      inputSchema: DeployKindInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, deployKind }) =>
      run(async () => {
        const updated = await deps.projects.update(
          project.toLowerCase(),
          { deployKind },
          { actor: deps.actor, email: deps.email },
        );
        return { project: updated.key, deployKind: updated.deployKind };
      }),
  );

  // AI-292: the settings page's "Questions per day"; same rule as PATCH /api/projects/{id}.
  server.registerTool(
    "set_daily_question_cap",
    {
      description:
        "Sets how many questions refine may ask in a project per rolling 24 hours: 0 to 50 (default 5); past it, refine records assumptions instead. Only Andy. Logged in the config change log, as on the settings page.",
      inputSchema: DailyQuestionCapInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, dailyQuestionCap }) =>
      run(async () => {
        const updated = await deps.projects.update(
          project.toLowerCase(),
          { dailyQuestionCap },
          { actor: deps.actor, email: deps.email },
        );
        return { project: updated.key, dailyQuestionCap: updated.dailyQuestionCap };
      }),
  );

  // AI-670 (ADR-0240): same rule as PATCH /api/projects/{id} (AI-40 parity).
  server.registerTool(
    "set_check_commands",
    {
      description:
        "Sets the commands a project's agent tasks run as its checks: build, fix and update-from-main tasks are told to run them, and the platform runs them itself in the build sandbox before it pushes an update from main or a fix. [] restores the default pnpm checks. Refused with the reason when a command fails validation. Only Andy. Logged in the config change log, as on the settings page.",
      inputSchema: CheckCommandsInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, commands }) =>
      run(async () => {
        const updated = await deps.projects.update(
          project.toLowerCase(),
          { checkCommands: commands },
          { actor: deps.actor, email: deps.email },
        );
        return {
          project: updated.key,
          checkCommands: updated.checkCommands,
          checksRun: checkCommandsOf(updated),
        };
      }),
  );

  // AI-482: one milestone at a time; same rule as PATCH /api/projects/{id} (AI-40 parity).
  server.registerTool(
    "set_milestones_in_order",
    {
      description:
        "Turns a project's milestones-in-order on or off. On: refine and build start, on their own, only tickets of the first approved milestone that isn't done, in roadmap order (and tickets with no milestone); later milestones' tickets wait, and their status line names the milestone ahead. When that milestone is done the next one starts on its own. Only Andy. Logged in the config change log.",
      inputSchema: MilestonesInOrderInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, enabled }) =>
      run(async () => {
        const updated = await deps.projects.update(
          project.toLowerCase(),
          { milestonesInOrder: enabled },
          { actor: deps.actor, email: deps.email },
        );
        return { project: updated.key, milestonesInOrder: updated.milestonesInOrder };
      }),
  );

  // AI-725 (ADR-0249): same rule as PATCH /api/projects/{id} (AI-40 parity).
  server.registerTool(
    "set_auto_build_size",
    {
      description:
        "Sets the largest ticket size a project's auto-build starts on its own: S, M or L, or null for any size (default). Above it, or with no size while one is set, a Ready ticket waits for Andy to start it by hand; its status line says why, and when nothing else can start auto-build's last decision is size_held. Doesn't turn auto-build on (set_auto_build does). Only Andy. Logged in the config change log.",
      inputSchema: AutoBuildSizeInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, maxSize }) =>
      run(async () => {
        const updated = await deps.projects.update(
          project.toLowerCase(),
          { autoBuildMaxSize: maxSize },
          { actor: deps.actor, email: deps.email },
        );
        return { project: updated.key, autoBuildMaxSize: updated.autoBuildMaxSize };
      }),
  );

  // ADR-0124: merge modes. Tighten only over MCP; loosening is done on the settings page.
  server.registerTool(
    "set_merge_mode",
    {
      description:
        "Sets a project's merge mode (who merges its PRs, ADR-0124), strictest first: manual, epic, low-risk, `all-clean` (Merge when green). Only Andy, and over MCP only to the same or a stricter mode: loosening is refused, change it on the project settings page. With no mode saved the merge check merges nothing, so over MCP only manual can be saved then (ADR-0134). Logged in the config change log.",
      inputSchema: MergeModeInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, mode }) =>
      run(async () => {
        const updated = await deps.projects.tightenMergeMode(project.toLowerCase(), mode, {
          actor: deps.actor,
          email: deps.email,
        });
        return { project: updated.key, mergeMode: effectiveMergeMode(updated) };
      }),
  );
}
