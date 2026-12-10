import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CatchUpId,
  CatchUpManifest,
  CatchUpView,
  type CatchUpFileCheck,
  type CodeHost,
} from "@andy/contracts";
import type { CatchUpSource, CatchUps } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Platform manual updates (AI-522, ADR-0204): the code-host source the domain's `CatchUps` reads, and
 * Start manual update, the Baseline page's manual trigger (owner only; the same service as MCP
 * `start_catch_up`). No cap of its own: each start is Andy's click (ADR-0191).
 */

/** The manifest's path in the baseline source. */
export const CATCH_UP_PATH = "platform/baseline/catch-up.json";
/** How long a repo file read is reused (as the Baseline page's drift, `DRIFT_CACHE_MS`). */
export const CATCH_UP_FILE_CACHE_MS = 5 * 60_000;
/** File reads kept per instance; the oldest goes first. */
const FILE_CACHE_MAX = 500;

/** Reads the manifest at the source's branch tip and repos' files, through the code host. */
export class CodeHostCatchUpSource implements CatchUpSource {
  private parsed: { sha: string; manifest: CatchUpManifest | null } | null = null;
  private readonly files = new Map<string, { at: number; text: string | null }>();
  private readonly branches = new Map<string, { at: number; branch: string }>();

  constructor(
    private readonly host: CodeHost,
    private readonly source: string,
    private readonly ref: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async manifest(): Promise<CatchUpManifest | null> {
    const sha = await this.host.branchSha(this.source, this.ref);
    if (!sha) throw new Error(`can't read ${this.source}@${this.ref}: is the App installed there?`);
    if (this.parsed?.sha === sha) return this.parsed.manifest;
    const text = await this.host.readFile(this.source, CATCH_UP_PATH, sha);
    const manifest = text === null ? null : CatchUpManifest.parse(JSON.parse(text));
    this.parsed = { sha, manifest };
    return manifest;
  }

  async holds(repo: string, check: CatchUpFileCheck): Promise<boolean> {
    const text = await this.file(repo, check.path);
    return text !== null && (check.contains === undefined || text.includes(check.contains));
  }

  forget(repo: string): void {
    const key = repo.toLowerCase();
    this.branches.delete(key);
    for (const k of [...this.files.keys()]) if (k.startsWith(`${key}:`)) this.files.delete(k);
  }

  private async file(repo: string, path: string): Promise<string | null> {
    const at = this.now().getTime();
    const key = `${repo.toLowerCase()}:${path}`;
    const hit = this.files.get(key);
    if (hit && at - hit.at < CATCH_UP_FILE_CACHE_MS) return hit.text;
    const text = await this.host.readFile(repo, path, await this.branch(repo, at));
    this.files.delete(key);
    this.files.set(key, { at, text });
    if (this.files.size > FILE_CACHE_MAX) {
      const oldest = this.files.keys().next().value;
      if (oldest !== undefined) this.files.delete(oldest);
    }
    return text;
  }

  private async branch(repo: string, at: number): Promise<string> {
    const key = repo.toLowerCase();
    const hit = this.branches.get(key);
    if (hit && at - hit.at < CATCH_UP_FILE_CACHE_MS) return hit.branch;
    const r = await this.host.getRepo(repo);
    if (!r) throw new Error(`the App isn't installed on ${repo}`);
    this.branches.set(key, { at, branch: r.defaultBranch });
    return r.defaultBranch;
  }
}

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });

export const StartCatchUpRequest = z
  .strictObject({ entryId: CatchUpId })
  .openapi("StartCatchUpRequest");

const startCatchUp = createRoute({
  security: [{ bearer: [] }],
  method: "post",
  path: "/api/projects/{projectId}/catch-ups",
  request: {
    params: ProjectParams,
    body: { content: { "application/json": { schema: StartCatchUpRequest } }, required: true },
  },
  responses: {
    201: json(CatchUpView, "The manual update ticket, in Up next"),
    403: json(ErrorBody, "Only the owner opens a manual update"),
    404: json(ErrorBody, "Unknown project or manual update"),
    409: json(ErrorBody, "Already done, or doesn't apply here"),
    422: json(ErrorBody, "A ticket for it is already open, or no managed repo"),
  },
});

export function registerCatchUpRoutes(app: OpenAPIHono<AuthEnv>, catchUps: CatchUps): void {
  app.openapi(startCatchUp, async (c) => {
    const { projectId } = c.req.valid("param");
    const { entryId } = c.req.valid("json");
    return c.json(await catchUps.start(projectId, entryId, actorOf(c.get("identity"))), 201);
  });
}

/** Listed in `api-routes.ts` (AI-145). Absent without the catch-up ledger. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.catchUps) registerCatchUpRoutes(app, s.catchUps);
};
