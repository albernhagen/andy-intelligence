import { Project } from "@andy/contracts";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Run, ToolDeps } from "./tools";

/** The architecture foundation (AI-494); the web's Project settings → Setup has the same. */

const ProjectKey = z
  .string()
  .transform((k) => k.trim().toUpperCase())
  .pipe(Project.shape.key)
  .describe('Project key, e.g. "AI".');

export function registerArchitectureTools(
  server: McpServer,
  deps: Pick<ToolDeps, "architecture" | "actor">,
  run: Run,
): void {
  const architecture = deps.architecture;
  if (!architecture) return;
  server.registerTool(
    "architecture_status",
    {
      description:
        "Owner only. Whether the project repo has its architecture foundation: docs/architecture/overview.md, a first ADR in docs/architecture/adr/, and the Architecture block in AGENTS.md (layering, testing and ADR rules), each present, missing or stale; `blocked` says why no PR would open (no brief on the default branch, nothing missing). Unreadable, with the reason, without a repo or GitHub.",
      inputSchema: { project: ProjectKey },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    ({ project }) => run(() => architecture.status(project.toLowerCase(), deps.actor)),
  );
  server.registerTool(
    "seed_architecture",
    {
      description:
        "Owner only. Opens one PR on the project repo with whatever of the architecture foundation is missing, rendered from the merged brief (docs/product/brief.md) with no model call: the overview and ADR-0001 only when absent (never overwritten), the AGENTS.md Architecture block added or refreshed (fixed text, no brief text). Approving a project plan opens it on its own; this is for existing projects. nothing_to_do, with the reason, when the brief isn't merged or nothing is missing. At most 5 an hour.",
      inputSchema: { project: ProjectKey },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    ({ project }) => run(() => architecture.propose(project.toLowerCase(), deps.actor)),
  );
}
