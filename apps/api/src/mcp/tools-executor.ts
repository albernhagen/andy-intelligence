import { ExecutorKind, TicketKey, type EventActor } from "@andy/contracts";
import type { TicketService } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** MCP tools for where a ticket's runs execute (ADR-0089); the UI and REST API have the same controls. */

interface ExecutorToolDeps {
  service: TicketService;
  email: string;
  actor: EventActor;
}

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

const SetExecutorInput = {
  ticket: TicketKey.describe('Ticket key, e.g. "AI-42".'),
  executor: ExecutorKind.nullable().describe(
    "actions: runs on GitHub Actions. local: runs on Andy's computer (local runner), and waits while it is away. null: clear the pick and follow the project's default.",
  ),
};

export function registerExecutorTools(server: McpServer, deps: ExecutorToolDeps, run: Run): void {
  server.registerTool(
    "set_executor",
    {
      description:
        "Sets where a ticket's agent tasks run: actions, local (Andy's computer, the local runner; the ticket waits while it is away), or null to follow the project's default. An agent task in flight keeps where it runs.",
      inputSchema: SetExecutorInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ ticket, executor }) =>
      run(async () => {
        const found = await deps.service.findByKey(ticket);
        return {
          ticket: found.key,
          ...(await deps.service.setExecutor(found.projectId, found.id, executor, deps.actor)),
        };
      }),
  );
}
