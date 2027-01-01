import { CONFIG_CHANGE_LIST_MAX, Project, type RoutingConfig } from "@andy/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { STEP_GROUPS, stepsOf } from "@andy/domain";
import { z } from "zod";
import type { ToolDeps } from "./tool-deps";

const ProjectKey = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .pipe(Project.shape.key)
  .describe('Project key, e.g. "AI". Omit for the global routing.');

/** What a client needs of a config: providers, each tier's routes, each step group's tier. */
const view = (c: RoutingConfig) => ({
  scope: c.scope,
  providers: c.providers,
  tiers: c.tiers,
  groups: c.groups,
  sizeTiers: c.sizeTiers,
  updatedAt: c.updatedAt,
});

/** The step groups as Models shows them (AI-777): each group's tier and the steps it covers. */
const groups = (c: RoutingConfig) =>
  Object.fromEntries(STEP_GROUPS.map((g) => [g, { tier: c.groups[g], steps: stepsOf(g) }]));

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
        "Model routing (the web: project settings → Models; global defaults: Settings → Models): which providers are on (claude-sub, the Claude subscription, with reserve, warn and pause levels; claude-api, the Claude API, paid per use and held by spend caps), each tier's routes in order (agent tool `harness`, always claude-code; provider; model; the first usable one runs), `groups` (AI-777): the tier of each step group, used by every step in it: chat (the chat box, refining a new ticket; default strong), planning (plans, briefs, epics, refine; strong), building (build, fix, update from main; by_size), reviewing (PR review, post-deploy checks, the integrator, the daily digest summary; strong) and weekly-reviews (the weekly architecture, design, product and system security reviews; frontier); `by_size`: the ticket's tier pin, else its size's tier in `sizeTiers` (AI-634; default S fast, M strong, L strong). A step Andy starts in the web app always runs as one direct Claude call. Without a project: the global routing, the defaults for projects without their own. With one: also the project's own config (null when it uses global's defaults: not confirmed yet) and the effective one it runs on, and `stepGroups`: each group's tier and the steps it covers. Set a group's tier with set_setting `groupTier`.",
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
    "confirm_routing",
    {
      description:
        "Confirms a project's model routing as Andy (owner only), as the setup path's Model routing step does (a project normally saves its routing itself at creation, AI-541): saves what the project runs on now (global's defaults) as its own routing, so a later change to the global defaults doesn't move it, and the setup step reads done. A project that already has its own routing is confirmed: nothing is saved. Answers the config and `stepGroups` (each step group's tier and its steps). Read get_routing first and confirm only after Andy says the routing is right. The first save is logged as a settings change.",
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
