import {
  CONFIG_CHANGE_LIST_MAX,
  Project,
  ProviderKey,
  ProviderRouting,
  Route,
  ROUTING_LIMITS,
  RunStep,
  Size,
  StepMode,
  StepTier,
  TierKey,
  UiStep,
  type RoutingConfig,
} from "@andy/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { STEP_GROUPS, stepsOf } from "@andy/domain";
import { z } from "zod";
import type { ToolDeps } from "./tools";

const ProjectKey = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .pipe(Project.shape.key)
  .describe('Project key, e.g. "AI". Omit for the global routing.');

/** What a client needs of a config: providers, each tier's routes, each step's tier. */
const view = (c: RoutingConfig) => ({
  scope: c.scope,
  providers: c.providers,
  tiers: c.tiers,
  steps: c.steps,
  modes: c.modes,
  sizeTiers: c.sizeTiers,
  updatedAt: c.updatedAt,
});

/** Steps as the routing editor groups them (AI-439): each group's steps with their tier. */
const groups = (c: RoutingConfig) =>
  Object.fromEntries(
    STEP_GROUPS.map((g) => [g, Object.fromEntries(stepsOf(g).map((s) => [s, c.steps[s]]))]),
  );

/**
 * Model routing over MCP (AI-239: M9.7): the same RoutingSettings rules as the REST routes.
 * Saves are owner-only and check every route's compatibility; a project's routing replaces
 * global's defaults for it (AI-435, ADR-0175). Each save is logged as a ConfigChange.
 */
export function registerRoutingTools(
  server: McpServer,
  deps: Pick<ToolDeps, "routing" | "actor" | "projectAccess">,
  run: <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>,
): void {
  const routing = deps.routing;
  if (!routing) return;

  server.registerTool(
    "get_routing",
    {
      description:
        "Model routing (the web: project settings → Models; global defaults: Settings → Models): which providers are on (with reserve, warn and pause levels; claude-sub's `chat`: interactive chat tries the subscription first), each tier's routes in order (agent tool `harness`, provider, model; the first usable one runs), which tier each step uses (`by_size`: the ticket's tier: its tier pin, else its size's tier in `sizeTiers`), `sizeTiers` (AI-634): which tier S, M and L tickets run on for `by_size` steps (default S fast, M strong, L strong), and `modes` (AI-531): whether each step Andy starts in the web app (brief, plan, `ideate` (shape an idea), refine, epic: an epic breakdown draft) runs inline (one direct Claude call) or as its agent task. Without a project: the global routing, the defaults for projects without their own. With one: also the project's own config (null when it uses global's defaults: not confirmed yet) and the effective one it runs on, and `stepGroups`, its steps as the web shows them: `chat` (a turn in the web app, a direct Claude API call paid per use) and `background` (agent tasks on Actions or the local runner, and jobs nobody waits on; the subscription by default).",
      inputSchema: { project: ProjectKey.optional() },
      annotations: { readOnlyHint: true },
    },
    ({ project }) =>
      run(async () => {
        const global = view(await routing.global());
        if (!project) return { global };
        const p = await routing.project(project.toLowerCase());
        return {
          global,
          project: {
            key: project,
            config: p.config && view(p.config),
            effective: view(p.effective),
            stepGroups: groups(p.effective),
          },
        };
      }),
  );

  server.registerTool(
    "set_tier_routes",
    {
      description: `Replaces one tier's routes, first choice first (at most ${ROUTING_LIMITS.routesPerTier}), as Andy (owner only). Global without a project; with one, the project's own routing (started from global's defaults when it has none), which replaces global's for it. Refused with the reason when a route can't run (claude-code needs claude-sub or claude-api and a Claude model: opus, sonnet, haiku, fable or a claude-… id; jules needs google-sub; opencode and direct need openrouter). Chat steps on the tier use its first Claude route's model and effort (fable runs Fable 5.2). A route's optional effort (low, medium, high, xhigh or max; left out: the model's default) works on claude-code only and is refused with the reason where the model doesn't take that level. Logged as a settings change.`,
      inputSchema: {
        project: ProjectKey.optional(),
        tier: TierKey,
        routes: z.array(Route).min(1).max(ROUTING_LIMITS.routesPerTier),
        reason: z.string().max(500).optional().describe("Why, shown in the change log."),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, tier, routes, reason }) =>
      run(async () =>
        view(
          await routing.setTierRoutes(
            project ? project.toLowerCase() : null,
            tier,
            routes,
            deps.actor,
            reason,
          ),
        ),
      ),
  );

  const scope = (project: string | undefined) => (project ? project.toLowerCase() : null);
  const why = z.string().max(500).optional().describe("Why, shown in the change log.");

  server.registerTool(
    "set_provider_routing",
    {
      description:
        "Sets one provider's switch and quota levels as Andy (owner only): enabled, reservePct, warnPct, pausePct (warn at most pause), dailyTaskLimit (google-sub only, else null), and chat (claude-sub only, optional: true makes interactive chat turns try the Claude subscription first and the Claude API second; turns that read web pages stay on the Claude API). Global (the defaults for projects without their own routing) without a project; with one, that project's own routing, which replaces global's for it (project AI keeps claude-api on). Logged as a settings change.",
      inputSchema: {
        project: ProjectKey.optional(),
        provider: ProviderKey,
        settings: ProviderRouting,
        reason: why,
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, provider, settings, reason }) =>
      run(async () =>
        view(await routing.setProvider(scope(project), provider, settings, deps.actor, reason)),
      ),
  );

  server.registerTool(
    "set_step_tier",
    {
      description:
        "Sets which tier a run step uses as Andy (owner only): frontier, strong, fast, cheap, or by_size (the ticket's tier pin, else its size's tier from set_size_tier). Global without a project, else the project's config. Logged as a settings change.",
      inputSchema: { project: ProjectKey.optional(), step: RunStep, tier: StepTier, reason: why },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, step, tier, reason }) =>
      run(async () =>
        view(await routing.setStepTier(scope(project), step, tier, deps.actor, reason)),
      ),
  );

  server.registerTool(
    "set_size_tier",
    {
      description:
        "Sets which tier tickets of one size (S, M, L) run on when a step is by_size, as Andy (owner only), as project settings → Models → By size does (AI-634). Defaults: S fast, M strong, L strong. A ticket's or epic's tier pin still wins. frontier runs Fable on every automatic build of that size: check the spend caps first. Global without a project (the defaults), else the project's config. Logged as a settings change.",
      inputSchema: { project: ProjectKey.optional(), size: Size, tier: TierKey, reason: why },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, size, tier, reason }) =>
      run(async () =>
        view(await routing.setSizeTier(scope(project), size, tier, deps.actor, reason)),
      ),
  );

  server.registerTool(
    "set_step_mode",
    {
      description:
        "Sets whether a step Andy starts in the web app runs inline or as an agent task, as Andy (owner only), as project settings → Models → Inline or agent does (AI-531). Steps: brief, plan (project plan), `ideate` (shape an idea), refine (a ticket's Refine by hand; auto-refine is always an agent), epic (an epic breakdown draft; auto-plan is always an agent). inline: one direct Claude call through the chat gateway (needs the Claude API provider, or the subscription's chat switch, on). agent: the step's agent task; its chat reads as off and says why. Global without a project (the defaults), else the project's config. Logged as a settings change.",
      inputSchema: { project: ProjectKey.optional(), step: UiStep, mode: StepMode, reason: why },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project, step, mode, reason }) =>
      run(async () =>
        view(await routing.setStepMode(scope(project), step, mode, deps.actor, reason)),
      ),
  );

  server.registerTool(
    "confirm_routing",
    {
      description:
        "Confirms a project's model routing as Andy (owner only), as the setup path's Model routing step does (a project normally saves its routing itself at creation, AI-541): saves what the project runs on now (global's defaults) as its own routing, so a later change to the global defaults doesn't move it, and the setup step reads done. A project that already has its own routing is confirmed: nothing is saved. Answers the config and `stepGroups` (chat and background steps with their tier). Read get_routing first and confirm only after Andy says the routing is right. The first save is logged as a settings change.",
      inputSchema: {
        project: ProjectKey.describe('Project key, e.g. "AI".'),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ project }) =>
      run(async () => {
        const config = await routing.confirmProject(project.toLowerCase(), deps.actor);
        return { confirmed: true, config: view(config), stepGroups: groups(config) };
      }),
  );

  server.registerTool(
    "list_routing_changes",
    {
      description: `Global routing's changes, newest first (at most ${CONFIG_CHANGE_LIST_MAX}): each with its id, the changed parts' before and after (diff), who (actor), when, reason and status (applied, or reverted). A project's routing changes are in its settings log (list_settings_changes).`,
      inputSchema: { limit: z.number().int().min(1).max(CONFIG_CHANGE_LIST_MAX).optional() },
      annotations: { readOnlyHint: true },
    },
    ({ limit }) => run(async () => ({ changes: await routing.globalChanges(deps.actor, limit) })),
  );

  server.registerTool(
    "revert_routing_change",
    {
      description:
        "Reverts one applied routing change, global or a project's, as Andy (owner only): the parts it changed go back to their before values through the normal save (validated, logged as a new change) and the original is marked reverted. Refused when a later change touched the same parts, and for a project's first save.",
      inputSchema: {
        id: z
          .string()
          .regex(/^[A-Za-z0-9-]{1,64}$/)
          .describe("The change's id, from list_routing_changes or list_settings_changes."),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ id }) =>
      run(async () => {
        // The change's project is checked here: the tool names none (AI-252).
        const canRead = (projectId: string) => deps.projectAccess.canRead(deps.actor, projectId);
        const { config, reverted } = await routing.revert(id, deps.actor, canRead);
        return { config: view(config), reverted };
      }),
  );
}
