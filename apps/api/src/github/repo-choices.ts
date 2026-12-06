import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import { Repo, type EventActor, type WorkTracker } from "@andy/contracts";
import { newRepoUrl, repoChoices, requireCan } from "@andy/domain";
import { actorOf, type AuthEnv } from "../auth";
import type { RouteModule } from "../services";
import type { GitHubConnection } from "./connection";

/**
 * The Add project picker (AI-562): the repos the GitHub App installation can see, each with the
 * project that already has it and the name and key it suggests, plus the links for a repo that
 * isn't listed (GitHub's new-repo page, the App's install page). `GET /api/github/repos` and MCP
 * `list_installed_repos` share this reader. Read live on each call: Andy refreshes the picker
 * after creating a repo or installing the App, so a cache would hide the repo he just added.
 */

export const RepoChoice = Repo.extend({
  /** Key of the project that already has this repo; null when it is free. */
  project: z.string().nullable(),
  suggested: z.object({ name: z.string(), key: z.string() }),
}).openapi("RepoChoice");

export const RepoChoices = z
  .object({
    connected: z.boolean(),
    /** Where Andy adds repos to the App's installation; null when GitHub isn't connected. */
    installUrl: z.string().nullable(),
    /** GitHub's new-repo page, owner filled in; append `&name=` for a name. */
    newRepoUrl: z.string(),
    repos: z.array(RepoChoice),
  })
  .openapi("RepoChoices");
export type RepoChoices = z.infer<typeof RepoChoices>;

export class RepoChoicesReader {
  constructor(
    private readonly tracker: Pick<WorkTracker, "listProjects">,
    private readonly connection: GitHubConnection | null,
  ) {}

  /** Owner only, as creating a project is: it lists every project's repos. */
  async read(by: EventActor): Promise<RepoChoices> {
    requireCan(by, "register_project", null);
    const connection = await this.connection?.get();
    const host = await this.connection?.codeHost();
    if (!connection || !host) {
      return { connected: false, installUrl: null, newRepoUrl: newRepoUrl(null), repos: [] };
    }
    const [repos, projects] = await Promise.all([
      host.listInstalledRepos(),
      this.tracker.listProjects(),
    ]);
    return {
      connected: true,
      installUrl: `https://github.com/apps/${connection.slug}/installations/new`,
      newRepoUrl: newRepoUrl(connection.owner),
      repos: repoChoices(repos, projects),
    };
  }
}

const route = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/github/repos",
  responses: {
    200: {
      content: { "application/json": { schema: RepoChoices } },
      description: "Repos the GitHub App can see, for Add project",
    },
    403: {
      content: { "application/json": { schema: z.object({ error: z.string() }) } },
      description: "Owner only",
    },
  },
});

export function registerRepoChoices(app: OpenAPIHono<AuthEnv>, reader: RepoChoicesReader): void {
  app.openapi(route, async (c) => c.json(await reader.read(actorOf(c.get("identity"))), 200));
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerRepoChoices(app, s.repoChoices);
