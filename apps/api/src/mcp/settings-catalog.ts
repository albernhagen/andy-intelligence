import {
  AlertIdentitySetting,
  BASELINE_REASON_MAX,
  BaselineItemKind,
  BaselineItemState,
  CHECK_COMMAND_LIMITS,
  CatchUpId,
  CheckCommands,
  checkCommandsOf,
  checksRunOf,
  E2E_COMMAND_MISSING,
  E2eCommand,
  e2eCommandWarning,
  DEFAULT_CHECK_COMMANDS,
  DeployKind,
  DeployWorkflowFile,
  DeploymentUrl,
  EnvironmentPolicy,
  LIVE_WEEKLY_REVIEW_TYPES,
  MergeModeChoice,
  Project,
  ProjectAutonomy,
  ProjectPriority,
  ProjectSpendCaps,
  ProviderKey,
  ProviderRouting,
  ROUTING_LIMITS,
  RUNS_AT_ONCE_MAX,
  Route,
  Size,
  SpendCaps,
  StepGroup,
  StepTier,
  TierKey,
  WEEKLY_REVIEW_TYPES,
  Worker,
  WorkTrackerError,
  type ProjectSettings,
  type RoutingConfig,
} from "@andy/contracts";
import {
  AUTONOMY_ALWAYS_YOURS,
  AUTONOMY_LEVELS,
  AUTONOMY_TEXT,
  MERGE_MODE_RISK,
  MERGE_MODE_TEXT,
  alertIdentityInUse,
  autonomyLabel,
  autonomyOf,
  effectiveMergeMode,
  formatMicroUsd,
  requireCan,
} from "@andy/domain";
import { z } from "zod";
import { updateDigest } from "../notify-digest";
import { shown as spendShown } from "./tools-spend";
import type { ToolDeps } from "./tool-deps";

/**
 * Every setting MCP `set_setting` can change (AI-780, ADR-0278): one entry per setting the web
 * sets, each with its value's schema and the same service call, so the same checks (owner only,
 * merge mode only tightens, spend caps under the global ones) as the per-setting tools it
 * replaced. A project setting's name is its `get_project_settings` field. `parity.test.ts`
 * fails when a web setting has no entry here.
 */

export type SettingScope = "project" | "global" | "either";

export interface SettingCall {
  deps: ToolDeps;
  /** The project's id (lower case); null for a global setting. */
  projectId: string | null;
  reason: string | undefined;
}

export interface SettingDef {
  scope: SettingScope;
  /** The value's schema; its description lists the valid values. */
  value: z.ZodType;
  /** What the setting does, one or two sentences. */
  text: string;
  /** False when the server has no service for it (the old tool wasn't registered either). */
  available?: (deps: ToolDeps) => boolean;
  apply: (call: SettingCall, value: never) => Promise<object>;
}

const def = <S extends z.ZodType>(d: {
  scope: SettingScope;
  value: S;
  text: string;
  available?: (deps: ToolDeps) => boolean;
  apply: (call: SettingCall, value: z.output<S>) => Promise<object>;
}): SettingDef => d;

const by = (deps: ToolDeps) => ({ actor: deps.actor, email: deps.email });

/** The project a project setting names; `set_setting` refuses one without it before this. */
function projectOf(call: SettingCall): string {
  if (call.projectId === null) throw new WorkTrackerError("not_found", "project not given");
  return call.projectId;
}

/** A service the setting needs; `availableSettings` hides the setting when it is missing. */
function need<T>(service: T | null | undefined, what: string): T {
  if (!service) throw new WorkTrackerError("conflict", `${what} is not set up on this server`);
  return service;
}

/** A project setting written by `ProjectService.update`, as PATCH /api/projects/{id} does. */
function field<K extends keyof ProjectSettings & keyof Project, S extends z.ZodType>(
  key: K,
  value: S,
  text: string,
  extra?: (p: Project, deps: ToolDeps) => object,
): SettingDef {
  return def({
    scope: "project",
    value,
    text,
    apply: async (call, v: z.output<S>) => {
      const patch: ProjectSettings = { [key]: v };
      const p = await call.deps.projects.update(projectOf(call), patch, by(call.deps), call.reason);
      return { project: p.key, [key]: p[key], ...extra?.(p, call.deps) };
    },
  });
}

const onOff = (on: string) => z.boolean().describe(`true: ${on} false: off.`);

/** The level as the settings page shows it: its name, what it differs in, what each level does. */
export function autonomyView(p: Project) {
  const state = autonomyOf(p);
  return { ...state, label: autonomyLabel(state) };
}

const AUTONOMY_LEVELS_TEXT = AUTONOMY_LEVELS.map(
  (level) => `${level} (${AUTONOMY_TEXT[level].label}): ${AUTONOMY_TEXT[level].runs}`,
).join(" ");

const routingView = (c: RoutingConfig) => ({
  scope: c.scope,
  providers: c.providers,
  tiers: c.tiers,
  groups: c.groups,
  sizeTiers: c.sizeTiers,
  updatedAt: c.updatedAt,
});

const routing = (deps: ToolDeps) => need(deps.routing, "model routing");
const hasRouting = (deps: ToolDeps) => Boolean(deps.routing);
const ROUTING_SCOPE =
  "Without `project`: the global routing (the defaults for projects without their own); with one, that project's own routing, which replaces global's for it.";

const projectCap = (what: string) =>
  ProjectSpendCaps.shape.dailyMicroUsd
    .optional()
    .describe(`${what} cap in micro-dollars; left out: unchanged; null: the global cap.`);
const globalCap = (what: string) =>
  SpendCaps.shape.dailyMicroUsd
    .optional()
    .describe(`${what} cap in micro-dollars; left out: unchanged.`);

const systemReviewSwitches = z
  .strictObject(
    Object.fromEntries(WEEKLY_REVIEW_TYPES.map((t) => [t, z.boolean().optional()])) as Record<
      (typeof WEEKLY_REVIEW_TYPES)[number],
      z.ZodOptional<z.ZodBoolean>
    >,
  )
  .refine((v) => Object.keys(v).length > 0, { message: "name at least one review type" })
  .describe(
    `Review types to switch, e.g. {"architecture": false}; types left out stay. Types: ${WEEKLY_REVIEW_TYPES.join(", ")} (runs weekly today: ${LIVE_WEEKLY_REVIEW_TYPES.join(", ")}).`,
  );

export const SETTINGS = {
  autonomy: def({
    scope: "project",
    value: ProjectAutonomy.describe(AUTONOMY_LEVELS.join(", ")),
    text: `How much runs without Andy (the change log names the level; the call's \`reason\` is not used); one level writes every automation switch in one settings change. ${AUTONOMY_LEVELS_TEXT} ${AUTONOMY_ALWAYS_YOURS} A level whose merge mode is looser than the one in force is refused here: pick it on the settings page.`,
    apply: async (call, level) => {
      const p = await call.deps.projects.setAutonomy(projectOf(call), level, by(call.deps), {
        onlyTighten: true,
      });
      return { project: p.key, autonomy: autonomyView(p) };
    },
  }),
  autoBuild: field(
    "autoBuild",
    onOff("Ready tickets are built on their own, top first, up to runsAtOnce and the caps."),
    "Auto-build (default off). Needs Builds on, which only the app sets.",
  ),
  autoBuildMaxSize: field(
    "autoBuildMaxSize",
    Size.nullable().describe("S, M or L; null: any size."),
    "The Tolerance (AI-1015), its only part since AI-1369: the largest ticket auto-build starts on its own (a larger or unsized Ready ticket waits for Andy).",
  ),
  autoRefine: field(
    "autoRefine",
    onOff("refine starts when a ticket is created or its questions are answered."),
    "Auto-refine.",
  ),
  autoPlan: field(
    "autoPlan",
    onOff("current milestones' epics and breakdowns are drafted, at most 8 a day."),
    "Auto-plan; drafts wait in Needs-you for approval.",
  ),
  autoBump: field(
    "autoBump",
    onOff("each security alert group with a fix starts one bump ticket, at most 3 a day."),
    "Auto-bump (default on); off: start each with `start_bump`.",
  ),
  autoCatchUp: field(
    "autoCatchUp",
    onOff("each platform manual update opens its ticket, at most 3 a day."),
    "Auto manual updates (default on); off: open each with `start_catch_up`.",
  ),
  autopilot: field(
    "autopilot",
    onOff(
      "the platform takes the recommended action on routine Needs-you items, logged with Undo.",
    ),
    "Autopilot (default on), at most 10 actions a project a day; spend, secrets, cloud, kept-path merges and goal changes always wait.",
  ),
  paused: field(
    "paused",
    onOff("refine and build start nothing on their own; tasks in flight finish."),
    "Pauses auto-build and auto-refine; starting by hand still works.",
  ),
  runsAtOnce: field(
    "runsAtOnce",
    Project.shape.runsAtOnce.unwrap().describe(`1 to ${RUNS_AT_ONCE_MAX}.`),
    "Agent tasks the project may have in flight at once (default 2); the global cap still applies.",
  ),
  parallelBuilds: field(
    "parallelBuilds",
    onOff("tickets of one epic may build at once, up to epicRunsAtOnce."),
    "Parallel builds (default off).",
  ),
  epicRunsAtOnce: field(
    "epicRunsAtOnce",
    z
      .number()
      .int()
      .describe(
        "1 up to runsAtOnce, the project's dial; refused outside it (the default 3 is always allowed).",
      ),
    "Runs at once per epic (default 3); refused above the project's agent tasks at once.",
  ),
  dispatchPriority: field(
    "dispatchPriority",
    ProjectPriority.describe("high, normal or low."),
    "Project priority (default normal): when agent task slots across projects are short, a freed slot goes to the highest priority first, longest wait first inside one; a project waiting over 30 minutes goes first.",
  ),
  milestonesInOrder: field(
    "milestonesInOrder",
    onOff("only the first approved milestone not done (and tickets with none) start."),
    "Milestones in order (default off).",
  ),
  dailyQuestionCap: field(
    "dailyQuestionCap",
    Project.shape.dailyQuestionCap.unwrap().describe("0 to 50."),
    "Questions refine may ask per rolling 24 hours (default 5); past it, refine records assumptions.",
  ),
  mergeMode: def({
    scope: "project",
    value: MergeModeChoice.describe(
      `Strictest first. ${MergeModeChoice.options.map((m) => `${m}: ${MERGE_MODE_TEXT[m]} Risk: ${MERGE_MODE_RISK[m]}`).join(" ")}`,
    ),
    text: "Whether PRs may merge without Andy reading them, and which (ADR-0124); it covers every PR the platform merges. Here only the same or a stricter mode: loosening is refused, change it on the settings page; with none saved only manual.",
    apply: async (call, mode) => {
      const p = await call.deps.projects.tightenMergeMode(
        projectOf(call),
        mode,
        by(call.deps),
        call.reason,
      );
      return { project: p.key, mergeMode: effectiveMergeMode(p) };
    },
  }),
  defaultWorker: field(
    "defaultWorker",
    Worker.describe("agent, me or ask."),
    "Who works tickets without their own pick (default agent).",
  ),
  emailNotifications: field(
    "emailNotifications",
    onOff("email Andy when this project's tickets start to need him."),
    "Needs-you email; nothing is sent while email is not configured.",
    (_p, deps) => ({
      emailConfigured: Boolean(deps.notifyEmail),
      emailKeyInvalid: !deps.notifyEmail && Boolean(deps.emailKeyInvalid),
    }),
  ),
  environments: field(
    "environments",
    EnvironmentPolicy.describe("prod-only or dev-and-prod."),
    "Release environments: one prod, or dev first then promote to prod. Read only while deployKind is cloud-run.",
  ),
  deployKind: field(
    "deployKind",
    DeployKind.describe("none, cloud-run or own-workflow."),
    "How the project ships; cloud-run turns on Post-deploy check, promote and rollback. own-workflow: the project's own workflow deploys it, and the platform records each deploy, checks it and opens a fix ticket when one fails; no promote or rollback. Set deployWorkflow before picking it.",
  ),
  deployWorkflow: field(
    "deployWorkflow",
    DeployWorkflowFile.nullable().describe(
      "A file name in .github/workflows, e.g. deploy-prod.yml; null: none.",
    ),
    "The workflow an own-workflow project deploys with. Refused unless the file is on the repo's default branch and runs on push to it; null is refused while deployKind is own-workflow.",
  ),
  deployUrl: field(
    "deployUrl",
    DeploymentUrl.nullable().describe("An https address with no credentials; null: none."),
    "An own-workflow project's live URL, checked after each deploy if it is a public https host name with no port; with null there is no health check.",
  ),
  alertIdentity: field(
    "alertIdentity",
    AlertIdentitySetting.nullable().describe(
      'A service account email (name@project.iam.gserviceaccount.com); "off" for none, kept off; or null for the default, ai-alerts-push@<prod GCP project>.iam.gserviceaccount.com.',
    ),
    "The service account whose alert pushes open bug tickets in this project's Up next (AI-1347, AI-1375); alertIdentityInUse is the one checked.",
    (p) => ({ alertIdentityInUse: alertIdentityInUse(p) }),
  ),
  checkCommands: field(
    "checkCommands",
    CheckCommands.describe(
      `At most ${CHECK_COMMAND_LIMITS.commands} commands of up to ${CHECK_COMMAND_LIMITS.chars} characters, one command each (no ; | & $ quotes, brackets or redirects). []: the checks detected from the repo's root files (go.mod: go vet, test and build; pnpm-lock.yaml or package.json: the pnpm scripts), else the default, ${DEFAULT_CHECK_COMMANDS.join(", ")}.`,
    ),
    "The commands build, fix and update-from-main tasks run as the project's checks.",
    (p) => ({ checksRun: checkCommandsOf(p), checksSource: checksRunOf(p).source }),
  ),
  e2eCommand: field(
    "e2eCommand",
    E2eCommand.describe(
      `One command of up to ${CHECK_COMMAND_LIMITS.chars} characters (no ; | & $ quotes, brackets or redirects). "": none set; the project shows "${E2E_COMMAND_MISSING}".`,
    ),
    "The end-to-end test command the integrator runs.",
    (p) => ({ warning: e2eCommandWarning(p) }),
  ),
  systemReviews: def({
    scope: "project",
    value: systemReviewSwitches,
    text: "The weekly system review switches (each on by default): a read-only agent task reviews the repo once a week per type.",
    apply: async (call, switches) => {
      const id = projectOf(call);
      const found = await call.deps.tracker.getProject(id);
      if (!found) throw new WorkTrackerError("not_found", `project ${id} not found`);
      const p = await call.deps.projects.update(
        id,
        { systemReviews: { ...found.systemReviews, ...switches } as typeof found.systemReviews },
        by(call.deps),
        call.reason,
      );
      return { project: p.key, systemReviews: p.systemReviews };
    },
  }),
  spendCaps: def({
    scope: "project",
    value: z
      .strictObject({
        dailyMicroUsd: projectCap("Daily"),
        monthlyMicroUsd: projectCap("Monthly"),
        perTaskMicroUsd: projectCap("Per-task"),
      })
      .describe("1 USD = 1,000,000 micro-dollars, whole numbers; each at or below the global cap."),
    text: "The project's own spend caps; refused above the global caps, lowering always allowed. `get_spend` reads caps and spend.",
    available: (deps) => Boolean(deps.spend),
    apply: async (call, caps) => {
      const id = projectOf(call);
      const { reason } = call;
      const view = await need(call.deps.spend, "spend").set(
        id,
        { caps, ...(reason === undefined ? {} : { reason }) },
        by(call.deps),
      );
      return spendShown(id.toUpperCase(), view);
    },
  }),
  globalSpendCaps: def({
    scope: "global",
    value: z
      .strictObject({
        dailyMicroUsd: globalCap("Daily"),
        monthlyMicroUsd: globalCap("Monthly"),
        perTaskMicroUsd: globalCap("Per-task"),
      })
      .describe("1 USD = 1,000,000 micro-dollars, whole numbers."),
    text: "The global spend caps: the ceiling every project's own caps can only lower. Saved against the caps just read, so a save in between is refused.",
    available: (deps) => Boolean(deps.globalSpendCaps),
    apply: async ({ deps, reason }, given) => {
      const global = need(deps.globalSpendCaps, "global spend caps");
      const current = await global.read();
      const caps = { ...current.caps, ...given } as typeof current.caps;
      const saved = await global.put(caps, current.updatedAt, deps.actor, reason);
      return {
        ...saved,
        capsUsd: Object.fromEntries(
          Object.entries(saved.caps).map(([k, n]) => [k, formatMicroUsd(n)]),
        ),
      };
    },
  }),
  dailyDigest: def({
    scope: "global",
    value: z
      .strictObject({
        enabled: z.boolean().optional().describe("true: send the digest each day."),
        hour: z.number().int().min(0).max(23).optional().describe("0–23, America/Denver."),
      })
      .optional()
      .describe("{} or left out: only read the settings (`nextAt`, `lastDay`, `lastOutcome`)."),
    text: "The daily Needs-you digest email (on by default, 7 AM Denver): one email of everything waiting on Andy. Refused while email is not configured.",
    apply: async ({ deps }, patch) => {
      if (patch?.enabled === undefined && patch?.hour === undefined) {
        requireCan(deps.actor, "change_email_settings", null);
        if (!deps.dailyDigest) {
          throw new WorkTrackerError(
            "conflict",
            "email is not configured, so there is no digest (runbook email-notifications.md)",
          );
        }
        return deps.dailyDigest.status();
      }
      return updateDigest(deps.dailyDigest ?? null, patch, deps.actor);
    },
  }),
  tierRoutes: def({
    scope: "either",
    value: z
      .strictObject({
        tier: TierKey,
        routes: z.array(Route).min(1).max(ROUTING_LIMITS.routesPerTier),
      })
      .describe(
        `{tier, routes}: the tier's routes, first choice first, at most ${ROUTING_LIMITS.routesPerTier}. A route is {\`harness\` (agent tool), provider, model, effort?}.`,
      ),
    text: `Replaces one tier's routes. Refused with the reason when a route can't run (every route runs on claude-code, on claude-sub or claude-api, with a Claude model: opus, sonnet, haiku, fable or a claude-… id) or the model doesn't take the effort. ${ROUTING_SCOPE}`,
    available: hasRouting,
    apply: async ({ deps, projectId, reason }, { tier, routes }) =>
      routingView(await routing(deps).setTierRoutes(projectId, tier, routes, deps.actor, reason)),
  }),
  providerRouting: def({
    scope: "either",
    value: z
      .strictObject({ provider: ProviderKey, settings: ProviderRouting })
      .describe(
        "{provider, settings}: settings {enabled, reservePct, warnPct, pausePct}; the levels apply to claude-sub's quota windows, while claude-api is held by spend caps.",
      ),
    text: `One provider's switch and quota levels. ${ROUTING_SCOPE}`,
    available: hasRouting,
    apply: async ({ deps, projectId, reason }, { provider, settings }) =>
      routingView(
        await routing(deps).setProvider(projectId, provider, settings, deps.actor, reason),
      ),
  }),
  groupTier: def({
    scope: "either",
    value: z
      .strictObject({ group: StepGroup, tier: StepTier })
      .describe(
        "{group, tier}: group chat, planning, building, reviewing or weekly-reviews; tier frontier, strong, fast, cheap or by_size.",
      ),
    text: `Which tier a step group uses, for every step in it (AI-777): chat (the chat box, refining a new ticket), planning (plans, briefs, epics, refine), building (build, fix, update from main), reviewing (PR review, post-deploy checks, the integrator), weekly-reviews (the weekly architecture, design, product and system security reviews; frontier by default, AI-1046). by_size: the ticket's tier pin, else its size's tier; a PR's first fix task runs on fast instead, a later one on its build's tier (a model pin wins over both, a tier pin doesn't). ${ROUTING_SCOPE}`,
    available: hasRouting,
    apply: async ({ deps, projectId, reason }, { group, tier }) =>
      routingView(await routing(deps).setGroupTier(projectId, group, tier, deps.actor, reason)),
  }),
  sizeTier: def({
    scope: "either",
    value: z
      .strictObject({ size: Size, tier: TierKey })
      .describe("{size, tier}: size S, M or L. Defaults: S fast, M strong, L strong."),
    text: `Which tier tickets of one size run on for by_size steps; frontier runs Fable on every automatic build of that size. ${ROUTING_SCOPE}`,
    available: hasRouting,
    apply: async ({ deps, projectId, reason }, { size, tier }) =>
      routingView(await routing(deps).setSizeTier(projectId, size, tier, deps.actor, reason)),
  }),
  baselineItem: def({
    scope: "project",
    value: z
      .strictObject({
        kind: BaselineItemKind.describe("path or rule."),
        id: z.string().min(1).max(200).describe("The item's `id` from `get_baseline_config`."),
        state: BaselineItemState,
        reason: z
          .string()
          .max(BASELINE_REASON_MAX)
          .optional()
          .describe("Needed for off and keep-local."),
      })
      .describe("{kind, id, state, reason?}: state follow, off or keep-local."),
    text: "One platform file or rule's state, as its row in Settings → Platform files. Refused for a security-floor item or an item `get_baseline_config` doesn't list. Returns the config.",
    available: (deps) => Boolean(deps.baselineConfig),
    // The value's reason, else the call's: either explains the deviation.
    apply: (call, { kind, id, state, reason }) =>
      need(call.deps.baselineConfig, "platform files").setItem(
        projectOf(call),
        { kind, id, state, reason: reason ?? call.reason ?? null },
        call.deps.actor,
      ),
  }),
  requiredChecks: def({
    scope: "project",
    value: z
      .array(z.string().max(200))
      .max(100)
      .describe(
        "The whole list of job names (or job IDs) from the project's .github/workflows/ci-project.yml; [] clears it.",
      ),
    text: "The project's own required checks: its main ruleset requires these after the platform's, so applying platform settings keeps them. Refused, naming the problem, for an empty, malformed or repeated name, a platform required check (`platformChecks` in `get_baseline_config`) or more than 20. A name no job reports blocks every merge until removed. Returns the config.",
    available: (deps) => Boolean(deps.baselineConfig),
    apply: (call, checks) =>
      need(call.deps.baselineConfig, "platform files").setRequiredChecks(
        projectOf(call),
        checks,
        call.deps.actor,
        call.reason,
      ),
  }),
  catchUpSkip: def({
    scope: "project",
    value: z
      .strictObject({
        catchUp: CatchUpId.describe("`catchUps[].id` from `get_baseline_config`."),
        reason: z
          .string()
          .max(BASELINE_REASON_MAX)
          .nullable()
          .describe(
            "Why it doesn't apply; null: stop skipping. The call's `reason` is not used here.",
          ),
      })
      .describe("{catchUp, reason}."),
    text: 'Marks a platform manual update "not for this project" with a reason, or stops skipping it. Returns the config.',
    available: (deps) => Boolean(deps.baselineConfig),
    apply: (call, { catchUp, reason }) =>
      need(call.deps.baselineConfig, "platform files").setCatchUpSkip(
        projectOf(call),
        catchUp,
        reason,
        call.deps.actor,
      ),
  }),
} satisfies Record<string, SettingDef>;

export type SettingName = keyof typeof SETTINGS;
export const SETTING_NAMES = Object.keys(SETTINGS) as SettingName[];

/** The settings this server can change: those whose service it has. */
export const availableSettings = (deps: ToolDeps): SettingName[] =>
  SETTING_NAMES.filter((n) => SETTINGS[n].available?.(deps) ?? true);

/** One line per setting for the tool's description. */
export const SETTINGS_TEXT = SETTING_NAMES.map((n) => {
  const s: SettingDef = SETTINGS[n];
  const scope =
    s.scope === "project" ? "project" : s.scope === "global" ? "global" : "global or project";
  return `- ${n} (${scope}): ${s.text} Value: ${s.value.description ?? ""}`;
}).join("\n");
