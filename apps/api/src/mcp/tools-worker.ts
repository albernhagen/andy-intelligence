import { TicketKey, WorkerChoice, type EventActor } from "@andy/contracts";
import type { TicketService } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** MCP tools for who does a ticket's work (ADR-0082); the UI and REST API have the same controls. */

interface WorkerToolDeps {
  service: TicketService;
  email: string;
  actor: EventActor;
}

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

const SetWorkerInput = {
  ticket: TicketKey.describe('Ticket key, e.g. "AI-42".'),
  worker: WorkerChoice.nullable().describe(
    "agent: agents may build it. me: Andy does it, no build starts. session: this session builds it by hand; no build starts, it isn't shown as Andy's, and the pick clears when its PR merges or it is Done (not on an epic). null: clear the pick and follow the project's default.",
  ),
};

export function registerWorkerTools(server: McpServer, deps: WorkerToolDeps, run: Run): void {
  server.registerTool(
    "set_worker",
    {
      description:
        "Sets who does a ticket's work: agent, me (Andy; no build starts), session (a session building it by hand; no build starts, nothing waits on Andy), or null to follow the project's default. Refine isn't affected. Switching a Ready ticket to agent can start its build when the project's auto-build is on.",
      inputSchema: SetWorkerInput,
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    ({ ticket, worker }) =>
      run(async () => {
        const found = await deps.service.findByKey(ticket);
        return {
          ticket: found.key,
          ...(await deps.service.setWorker(found.projectId, found.id, worker, deps.actor)),
        };
      }),
  );
}
