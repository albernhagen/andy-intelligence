import { WorkTrackerError, type EventActor } from "@andy/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CROSS_PROJECT_TOOLS,
  projectsOfInput,
  refusedTarget,
  type ProjectAccess,
} from "../project-access";
import * as toolGroups from "./tool-groups";
import { run, type ToolDeps, type ToolGroup } from "./tool-deps";

/**
 * MCP tools: thin adapters over TicketService, RunService and the other domain services, the
 * same rules the REST API and UI use. Every caller passed the allow-list and acts as
 * `deps.actor` (`user:<uid>`, AI-19); owner-only rules decide through `can`. Each `tools-*.ts`
 * module registers its own tools and has one line in `tool-groups.ts` (AI-145). What they share
 * (`ToolDeps`, `run`, `summary`) lives in `tool-deps.ts` (AI-1111).
 */

export function registerTools(server: McpServer, deps: ToolDeps): void {
  const groups: Record<string, ToolGroup> = toolGroups;
  const checked = withProjectAccess(server, deps.projectAccess, deps.actor);
  for (const register of Object.values(groups)) register(checked, deps, run);
}

type ToolCallback = (...args: unknown[]) => unknown;

/**
 * The server every tool group registers on (AI-252: M8.3). Before a handler runs, every project
 * its input names (`project`, and each ticket key's prefix) is checked; a refusal is the same "not
 * found" an unknown one gets. A call that names no project runs only for a tool listed in
 * `CROSS_PROJECT_TOOLS`; any other is refused (fail closed).
 */
export function withProjectAccess(
  server: McpServer,
  access: ProjectAccess,
  actor: EventActor,
): McpServer {
  const checked = Object.create(server) as McpServer;
  const register = server.registerTool.bind(server) as (
    name: string,
    config: { inputSchema?: unknown },
    cb: ToolCallback,
  ) => unknown;
  const guarded = (name: string, config: { inputSchema?: unknown }, cb: ToolCallback) =>
    // A tool without input gets only `extra`; one with input gets its parsed args first.
    register(name, config, async (...callArgs: unknown[]) => {
      const targets = config.inputSchema ? projectsOfInput(callArgs[0]) : [];
      if (targets.length === 0 && !(name in CROSS_PROJECT_TOOLS)) {
        console.error(
          JSON.stringify({
            severity: "ERROR",
            component: "project-access",
            message: "tool has no project scope",
            tool: name,
            actor,
          }),
        );
        return refuse("not found");
      }
      const refused = await refusedTarget(access, actor, targets);
      return refused ? refuse(refused.error) : cb(...callArgs);
    });
  checked.registerTool = guarded as unknown as McpServer["registerTool"];
  return checked;
}

const refuse = (error: string) =>
  run(() => Promise.reject(new WorkTrackerError("not_found", error)));
