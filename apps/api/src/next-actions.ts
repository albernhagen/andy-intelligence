import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  NextActions,
  NEXT_ACTIONS_MAX,
  WorkTrackerError,
  type EventActor,
  type ProjectPlan,
  type WorkTracker,
} from "@andy/contracts";
import {
  boardCards,
  can,
  countIn,
  nextActions,
  workViewCounts,
  type BoardReader,
  type BriefService,
  type MergeHoldReader,
  type ProjectPlanService,
  type ProjectReadCache,
  type RoadmapLike,
  type RoadmapReader,
  type SetupFacts,
} from "@andy/domain";
import { signedIn, type AuthEnv } from "./auth";
import type { OnboardingReader } from "./onboarding";
import type { RouteModule } from "./services";
import { readWaiting, type WaitingSources } from "./waiting-counts";

/**
 * A project's next actions (AI-445): what the web's "What's next" card and MCP `next_actions`
 * show, from one reader so they can't differ. Reads only what the board and the setup bar already
 * read, through their caches (ADR-0028): the board's tickets (one document read while the project
 * is unchanged, AI-222), the roadmap built from the same board, the plan and, for the owner while
 * the setup path is open, the onboarding steps and brief. A failed roadmap or setup read drops
 * only its own actions.
 */

const failed = (what: string, projectId: string, err: unknown) =>
  console.error(
    JSON.stringify({
      severity: "ERROR",
      message: `next actions: ${what} read failed`,
      projectId,
      error: String(err),
    }),
  );

const CLOSED = new Set(["done", "cancelled"]);

/** The red tip's checks on GitHub, or the repo's Actions runs when the tip isn't known. */
export function checksUrlOf(repo: string, sha: string | null): string {
  return sha && /^[0-9a-f]{7,64}$/i.test(sha)
    ? `https://github.com/${repo}/commit/${sha}`
    : `https://github.com/${repo}/actions`;
}

export class NextActionsReader {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly board: Pick<BoardReader, "tickets">,
    private readonly plans: Pick<ProjectPlanService, "get">,
    private readonly brief: Pick<BriefService, "status">,
    private readonly onboarding: Pick<OnboardingReader, "read">,
    private readonly roadmap: Pick<RoadmapReader, "project">,
    /** AI-505: repos whose merges are held for a red default branch; null: not read. */
    private readonly holds: Pick<MergeHoldReader, "forRepos"> | null = null,
    /**
     * AI-539: what the inbox counts, so the needs-you action's number is the inbox's; null: only
     * the project's flagged tickets (tests).
     */
    private readonly waiting: WaitingSources | null = null,
    /**
     * AI-815: the answer kept per caller on the all-projects counter, which every project
     * write and every web write moves, a minute at most (merge holds come from GitHub), so a
     * repeat read with nothing changed reads one document; a first read was up to 2,800.
     * Null: every read loads.
     */
    private readonly cache: Pick<ProjectReadCache, "allProjects"> | null = null,
  ) {}

  read(projectId: string, actor: EventActor): Promise<NextActions> {
    const load = () => this.load(projectId, actor);
    return this.cache
      ? this.cache.allProjects(`next-actions\u0000${projectId}\u0000${actor}`, load)
      : load();
  }

  private async load(projectId: string, actor: EventActor): Promise<NextActions> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const [tickets, roadmap, holds] = await Promise.all([
      this.board.tickets(projectId),
      this.roadmap.project(projectId).catch((err: unknown) => {
        failed("roadmap", projectId, err);
        return null;
      }),
      // A failed read drops only this action; the reader logs a repo it can't read.
      this.holds?.forRepos(project.repos).catch((err: unknown) => {
        failed("merge holds", projectId, err);
        return [];
      }) ?? Promise.resolve([]),
    ]);
    const open = tickets.filter((t) => !t.archived);
    // Stories as the board's stage counts have them: epics left out (ADR-0164).
    const storyCount = open.filter((t) => t.type !== "epic").length;
    // The board's setup bar: only for a project with no stories or one with a plan.
    const plan = await this.plans.get(projectId);
    const actions = nextActions({
      projectId,
      storyCount,
      setup:
        storyCount > 0 && plan === null
          ? null
          : await this.setupFacts(projectId, actor, roadmap, plan),
      roadmap,
      needsYou: await this.needsYou(projectId, actor, roadmap, open),
      // The board's Blocked chip, from the same tickets and rule, so the two numbers agree.
      blocked: workViewCounts(boardCards(open), new Map(tickets.map((t) => [t.id, t]))).blocked,
      // Past the cap only: a flaky check re-running for a few minutes isn't worth a line.
      mainRed: holds
        .filter((h) => h.raised)
        .map((h) => ({
          repo: h.repo,
          checks: h.checks,
          waiting: h.waiting,
          checksUrl: checksUrlOf(h.repo, h.sha),
        })),
    });
    return { projectId, actions: actions.slice(0, NEXT_ACTIONS_MAX) };
  }

  /**
   * The project's Needs-you count, as its inbox heading and side nav show it (AI-539): every row
   * with an action. Its own roadmap stands in for every project's (only this project is counted).
   */
  private async needsYou(
    projectId: string,
    actor: EventActor,
    roadmap: RoadmapLike | null,
    open: readonly { needsAttention: boolean; stage: string }[],
  ): Promise<number> {
    if (!this.waiting) return open.filter((t) => t.needsAttention && !CLOSED.has(t.stage)).length;
    const { counts } = await readWaiting(
      this.waiting,
      actor,
      (id) => Promise.resolve(id === projectId),
      { projectId, roadmaps: roadmap ? [roadmap] : [] },
    );
    return countIn(counts, projectId);
  }

  /**
   * The setup path's facts, as the setup page reads them (the board's setup bar and MCP
   * `project_setup`). Null for a reader who may not see the brief (owner only), and when a setup
   * read fails. `roadmap` and `plan`: already read by the caller; undefined reads them here.
   */
  async setupFacts(
    projectId: string,
    actor: EventActor,
    roadmap?: Pick<RoadmapLike, "milestones"> | null,
    known?: ProjectPlan | null,
  ): Promise<SetupFacts | null> {
    if (!can(actor, "submit_brief", projectId)) return null;
    const plan = known === undefined ? await this.plans.get(projectId) : known;
    try {
      const [brief, onboarding] = await Promise.all([
        this.brief.status(projectId, actor),
        this.onboarding.read(projectId),
      ]);
      return {
        briefOnDefaultBranch: brief.readable ? brief.onDefaultBranch : null,
        plan,
        onboarding,
        milestones: milestoneCounts(
          roadmap === undefined ? await this.roadmap.project(projectId).catch(() => null) : roadmap,
        ),
      };
    } catch (err) {
      // A failed setup read hides only the setup action; tickets waiting on Andy still show.
      failed("setup", projectId, err);
      return null;
    }
  }
}

/** The roadmap's milestone counts for the setup path (AI-747); null when it couldn't be read. */
function milestoneCounts(
  roadmap: Pick<RoadmapLike, "milestones"> | null,
): SetupFacts["milestones"] {
  if (!roadmap) return null;
  const { milestones } = roadmap;
  return {
    total: milestones.length,
    approved: milestones.filter((m) => m.status === "approved").length,
  };
}

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});

const route = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/next-actions",
  request: { params: z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) }) },
  responses: {
    200: json(NextActions, "What to do next, in order; empty: nothing"),
    400: json(ErrorBody, "Invalid request"),
    404: json(ErrorBody, "Not found"),
  },
});

export function registerNextActionsRoutes(
  app: OpenAPIHono<AuthEnv>,
  reader: NextActionsReader,
): void {
  app.openapi(route, async (c) => {
    const { actor } = signedIn(c.get("identity"));
    return c.json(await reader.read(c.req.valid("param").projectId, actor), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerNextActionsRoutes(app, s.nextActions);
