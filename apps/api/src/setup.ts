import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { notFound, type CodeHost, type WorkTracker } from "@andy/contracts";
import {
  BASELINE_FILES,
  BASELINE_SOURCE_PATHS,
  isBaselineSource,
  SETUP_ITEMS,
  THREAT_MODEL_PATH,
  setupChecklist,
  type RepoFacts,
} from "@andy/domain";
import type { AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * A project's setup checklist (AI-95: M5.15): the five steps from AI-65, decided by the domain
 * from repo facts read here through the `CodeHost` port. Signed-in read only; it never does a
 * step. Each view reads the project's first repo once plus one file per baseline file and the
 * threat model (a fixed 15 calls, ADR-0028), in parallel.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

/** Cap on a code-host error shown in an item's detail (ADR-0028). */
const ERROR_MAX = 200;

const keys = Object.keys(SETUP_ITEMS) as [
  keyof typeof SETUP_ITEMS,
  ...(keyof typeof SETUP_ITEMS)[],
];
export const SetupChecklistBody = z
  .object({
    repo: z.string().nullable(),
    complete: z.boolean(),
    items: z.array(
      z.object({
        key: z.enum(keys),
        label: z.string(),
        status: z.enum(["done", "missing", "unknown", "not_yet"]),
        detail: z.string().nullable(),
      }),
    ),
  })
  .openapi("SetupChecklist");

const setupRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/setup",
  request: { params: ProjectParams },
  responses: {
    200: json(
      SetupChecklistBody,
      "The setup steps (M6 ones hidden for now), each done, missing, unknown or not yet",
    ),
    400: json(ErrorBody, "Invalid request"),
    404: json(ErrorBody, "Not found"),
  },
});

function log(message: string, fields: object) {
  console.log(JSON.stringify({ severity: "WARNING", message, component: "setup", ...fields }));
}

/** What the code host says about `repo`; a thrown error becomes an `error` fact, never "done". */
export async function readRepoFacts(
  codeHost: CodeHost | null,
  repo: string | undefined,
): Promise<RepoFacts> {
  if (!repo) return { kind: "no_repo" };
  if (!codeHost) return { kind: "not_installed", repo };
  try {
    const found = await codeHost.getRepo(repo);
    if (!found) return { kind: "not_installed", repo };
    const ref = found.defaultBranch;
    const present = async (path: string) =>
      (await codeHost.readFile(found.fullName, path, ref)) !== null;
    const [baseline, threatModel] = await Promise.all([
      Promise.all(
        BASELINE_FILES.map(async (path: string) => {
          if (await present(path)) return null;
          // AI-747: the source repo keeps some platform files at their manifest source path.
          const from = isBaselineSource(found.fullName) ? BASELINE_SOURCE_PATHS[path] : undefined;
          return from !== undefined && (await present(from)) ? null : path;
        }),
      ),
      present(THREAT_MODEL_PATH),
    ]);
    return {
      kind: "read" as const,
      repo: found.fullName,
      missingBaselineFiles: baseline.filter((p): p is string => p !== null),
      threatModel,
    };
  } catch (err) {
    const error = (err instanceof Error ? err.message : String(err)).slice(0, ERROR_MAX);
    log("setup checklist couldn't read the repo", { repo, error });
    return { kind: "error", repo, error };
  }
}

/**
 * The project's setup checklist (AI-95), read one way for the settings page and MCP
 * `project_setup` (AI-287). An unknown project is `not_found`.
 */
export class SetupChecklistReader {
  constructor(
    private readonly tracker: WorkTracker,
    private readonly codeHost: CodeHost | null,
  ) {}

  async read(projectId: string): Promise<ReturnType<typeof setupChecklist>> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    return setupChecklist(project, await readRepoFacts(this.codeHost, project.repos[0]));
  }
}

export function registerSetupRoutes(app: OpenAPIHono<AuthEnv>, reader: SetupChecklistReader): void {
  app.openapi(setupRoute, async (c) =>
    c.json(await reader.read(c.req.valid("param").projectId), 200),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerSetupRoutes(app, s.setup);
