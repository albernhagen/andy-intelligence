import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  NextActions,
  NEXT_ACTIONS_MAX,
  WorkTrackerError,
  type EventActor,
  type WorkTracker,
} from "@andy/contracts";
import {
  can,
  nextActions,
  type BriefService,
  type ProjectPlanService,
  type RoadmapReader,
  type SetupFacts,
} from "@andy/domain";
import { signedIn, type AuthEnv } from "./auth";
import type { OnboardingReader } from "./onboarding";
import type { RouteModule } from "./services";

/**
 * A project's next actions (AI-445): what the web's "What's next" card and MCP `next_actions`
 * show, from one reader so they can't differ. Reads only what the board's setup bar and the
 * roadmap already read (their caches apply, ADR-0028): one stage count, one Needs-you ticket
 * list, the plan, the roadmap and, while the setup path is open, the onboarding steps and brief.
 */

const CLOSED = new Set(["done", "cancelled"]);

export class NextActionsReader {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "countByStage" | "listTickets">,
    private readonly plans: Pick<ProjectPlanService, "get">,
    private readonly brief: Pick<BriefService, "status">,
    private readonly onboarding: Pick<OnboardingReader, "read">,
    private readonly roadmap: Pick<RoadmapReader, "project">,
  ) {}

  async read(projectId: string, actor: EventActor): Promise<NextActions> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const [counts, flagged, roadmap] = await Promise.all([
      this.tracker.countByStage(projectId),
      this.tracker.listTickets(projectId, { needsAttention: true }),
      this.roadmap.project(projectId),
    ]);
    const storyCount = Object.values(counts).reduce((a, b) => a + b, 0);
    const actions = nextActions({
      projectId,
      storyCount,
      setup: await this.setupFacts(projectId, storyCount, actor),
      roadmap,
      needsYou: flagged.filter((t) => !t.archived && !CLOSED.has(t.stage)).length,
      blocked: roadmap.epics.reduce((n, e) => n + e.counts.blocked, 0),
    });
    return { projectId, actions: actions.slice(0, NEXT_ACTIONS_MAX) };
  }

  /**
   * The setup path's facts, as the board's setup bar reads them: only for a project with no
   * stories or one with a plan. Null for a reader who may not see the brief (owner only), and
   * when a setup read fails.
   */
  private async setupFacts(
    projectId: string,
    storyCount: number,
    actor: EventActor,
  ): Promise<SetupFacts | null> {
    const plan = await this.plans.get(projectId);
    if (storyCount > 0 && plan === null) return null;
    if (!can(actor, "submit_brief", projectId)) return null;
    try {
      const [brief, onboarding] = await Promise.all([
        this.brief.status(projectId, actor),
        this.onboarding.read(projectId),
      ]);
      return {
        briefOnDefaultBranch: brief.readable ? brief.onDefaultBranch : null,
        plan,
        onboarding,
      };
    } catch (err) {
      // A failed setup read hides only the setup action; tickets waiting on Andy still show.
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "next actions: setup read failed",
          projectId,
          error: String(err),
        }),
      );
      return null;
    }
  }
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
