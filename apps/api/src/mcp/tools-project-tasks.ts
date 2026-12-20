import { Project, type EventActor, type Run as AgentTask } from "@andy/contracts";
import type { RunService } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

/**
 * MCP tools that start project-level agent tasks (AI-320; AI-134 built them): plan-project
 * (draft-brief was removed, AI-960). It calls `RunService.requestProjectTask`, as
 * `POST …/plan/agent-task` does:
 * owner only, one of each in flight per project, the
 * agent-tasks-at-once dial, the global cap and the spend reservation, with the same refusals.
 */

interface ProjectTaskToolDeps {
  runs: Pick<RunService, "requestProjectTask">;
  actor: EventActor;
}

type Run = <T extends object>(fn: () => Promise<T>) => Promise<CallToolResult>;

const ProjectKey = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .pipe(Project.shape.key)
  .describe('Project key, e.g. "AI".');

/** What `build` and `refine` return about a started task, so every start reads the same. */
const started = (task: AgentTask) => ({
  run: {
    id: task.id,
    step: task.step,
    status: task.status,
    model: task.route.model,
    deadline: task.deadline,
    link: task.links.executorRun ?? null,
  },
});

export function registerProjectTaskTools(
  server: McpServer,
  deps: ProjectTaskToolDeps,
  run: Run,
): void {
  const id = (key: string) => key.toLowerCase();

  server.registerTool(
    "start_plan_project",
    {
      description:
        "Owner only. Starts a plan-project agent task now: an agent reads the project's brief read-only, follows platform/procedures/plan-project.md and stores its plan as a proposal for Andy (Needs-you), as `submit_project_plan` would (about 10-40 minutes). Spends Claude quota. Refused while a plan waits or is approved, while a plan-project task is in flight, at the agent-tasks-at-once dial or the cap across projects, or without a repo or GitHub connection.",
      inputSchema: { project: ProjectKey },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ project }) =>
      run(async () =>
        started(await deps.runs.requestProjectTask(id(project), "plan-project", {}, deps.actor)),
      ),
  );
}
