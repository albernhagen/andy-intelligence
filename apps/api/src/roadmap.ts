import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CostTotals,
  MilestoneCase,
  MilestoneStatus,
  Size,
  Stage,
  Workflow,
  WorkflowActor,
} from "@andy/contracts";
import {
  type ProjectReadCache,
  type ProjectRoadmap as ProjectRoadmapValue,
  type RoadmapEpic as RoadmapEpicValue,
  type Roadmap as RoadmapValue,
  type RoadmapReader,
} from "@andy/domain";
import { signedIn, type AuthEnv } from "./auth";
import type { ProjectAccess } from "./project-access";
import type { RouteModule } from "./services";

/**
 * The roadmap (AI-193: M4.25, ADR-0108): top-level epics with outcome, "Done when", state,
 * progress and open-ticket counts, grouped under the project's milestones in order (AI-305:
 * M4.35, ADR-0131), for one project or every readable one. Read-only; computed from each
 * project's board through the read cache (ADR-0126) and one milestone list; first 50 projects.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const Count = z.number().int().nonnegative();

const Cost = CostTotals.extend({
  partial: z.boolean().describe("Some tickets' totals could not be read: the sums may be low"),
}).describe(
  "Summed over tickets that aren't Cancelled (AI-456, ADR-0183): paid dollars, subscription-equivalent dollars (an estimate, not money spent), tokens in and out, finished agent tasks and those with unknown cost",
);

const Estimate = z
  .object({
    remainingLowUsd: z.number().nonnegative(),
    remainingHighUsd: z.number().nonnegative(),
    estimatedTickets: Count,
    unestimatedTickets: Count,
  })
  .describe(
    "What its unfinished tickets are likely to cost still (AI-457), in dollars at API prices: each one's size range less what it has spent, summed. unestimatedTickets: unfinished tickets with no size, or too few finished tickets of their size",
  );
const SizeEstimate = z
  .object({
    lowUsd: z.number().nonnegative(),
    highUsd: z.number().nonnegative(),
    samples: Count,
    from: z.enum(["project", "all"]),
  })
  .nullable();

const epicFields = {
  key: z.string(),
  title: z.string(),
  outcome: z.string().nullable(),
  doneWhen: z.array(z.string()),
  stage: Stage,
  state: z.enum(["not_started", "in_progress", "waiting_for_check", "done"]),
  progress: z.object({ done: Count, total: Count }),
  counts: z.object({
    needsYou: Count,
    inReview: Count,
    inProgress: Count,
    blocked: Count,
    notStarted: Count,
  }),
  cost: Cost,
  estimate: Estimate,
  tickets: z
    .array(
      z.object({
        key: z.string(),
        title: z.string(),
        stage: Stage,
        size: Size.nullable(),
        step: z.object({ key: z.string(), label: z.string() }),
        actor: WorkflowActor,
        headline: z.string(),
        needsYou: z.boolean(),
      }),
    )
    .describe(
      "Derived (AI-620): its own non-epic tickets in rank order, not archived or Cancelled, at most 50 (truncated past it): key, title, stage, size, its workflow's current step, who moves it next (andy, system, nobody), the strip's headline and whether it waits on Andy",
    ),
  workflow: Workflow.nullable().describe(
    "Derived (AI-620): its workflow strip, as the ticket page and status show it (draft, answer, approve, build, done), except that a sent-back breakdown is not read: an epic with no tickets then reads 'No tickets yet', not 'Sent back'. null: not read",
  ),
};
const ChildEpic = z.object({
  ...epicFields,
  children: z.tuple([]).describe("Always empty: nested one level only"),
});
const RoadmapEpic = z.object({
  ...epicFields,
  children: z.array(ChildEpic),
}) satisfies z.ZodType<RoadmapEpicValue>;

const RoadmapMilestone = z.object({
  id: z.string(),
  name: z.string(),
  outcome: z.string(),
  order: z.number().int(),
  status: MilestoneStatus,
  done: z.boolean().describe("Computed: approved, with every epic Done"),
  progress: z.object({ done: Count, total: Count }),
  counts: epicFields.counts,
  cost: Cost,
  estimate: Estimate,
  epicKeys: z.array(z.string()),
  case: MilestoneCase.nullable().describe("Why it is worth building (ADR-0149); null: none yet"),
  spec: z
    .string()
    .nullable()
    .describe("Its spec from an accepted interview (AI-452): untrusted model text; null: none"),
  effort: z
    .object({
      tickets: Count,
      sizes: z.object({ S: Count, M: Count, L: Count, unsized: Count }),
    })
    .describe("Derived: its tickets that aren't Cancelled, and how many of each size"),
  nextStep: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("start_interview") }),
      z.object({
        kind: z.literal("continue_interview"),
        proposal: z.boolean(),
        accepting: z.boolean(),
      }),
      z.object({ kind: z.literal("refine_interview") }),
      z.object({ kind: z.literal("interview_busy"), milestoneId: z.string(), name: z.string() }),
      z.object({ kind: z.literal("chat_off"), reason: z.string() }),
    ])
    .nullable()
    .describe(
      "Derived (AI-453): the step that moves an approved milestone on through its interview with Claude. start_interview: no epics yet, chat on. continue_interview: its interview is under way (proposal: epics wait for the accept; accepting: an accept hasn't finished). refine_interview: it has epics, chat on, no interview under way; its interview can still ask questions and propose what's missing (AI-517). interview_busy: another milestone's interview is under way. chat_off: why; add an epic and break it down instead. null: none",
    ),
  workflow: Workflow.nullable().describe(
    "Derived (AI-536): its workflow strip: steps (approve, plan, breakdown, build, done) with the current one, who acts next (andy, system, nobody), a headline, Andy's one action with its deep link, what runs on its own next, what is running now (drafting turns and tasks, with since when) and open questions (required, optional). null: not read",
  ),
});

export const ProjectRoadmap = z
  .object({
    projectId: z.string(),
    projectKey: z.string(),
    projectName: z.string(),
    milestones: z.array(RoadmapMilestone),
    noMilestone: z.array(z.string()).describe("Top-level epics with no milestone, by key"),
    epics: z.array(RoadmapEpic),
    estimates: z
      .object({ S: SizeEstimate, M: SizeEstimate, L: SizeEstimate })
      .describe(
        "What a ticket of each size is likely to cost (AI-457): the 25th to 75th percentile of what finished tickets of that size cost, at API prices; from: this project's tickets, or all readable projects' when it has too few; null: fewer than 3 finished",
      ),
    truncated: z.boolean(),
  })
  .openapi("ProjectRoadmap") satisfies z.ZodType<ProjectRoadmapValue>;

export const Roadmap = z
  .object({ projects: z.array(ProjectRoadmap), truncated: z.boolean() })
  .openapi("Roadmap") satisfies z.ZodType<RoadmapValue>;

const projectRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/roadmap",
  request: { params: ProjectParams },
  responses: {
    200: json(ProjectRoadmap, "The project's top-level epics with state, progress and counts"),
    400: json(ErrorBody, "Invalid request"),
    404: json(ErrorBody, "Not found"),
  },
});

const allRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/roadmap",
  responses: {
    200: json(Roadmap, "One roadmap per readable project, first 50 by key"),
  },
});

export function registerRoadmapRoutes(
  app: OpenAPIHono<AuthEnv>,
  roadmap: RoadmapReader,
  access: ProjectAccess,
  readCache: ProjectReadCache | null = null,
): void {
  app.openapi(projectRoute, async (c) => {
    const { actor } = signedIn(c.get("identity"));
    // AI-457: other projects' finished tickets shape an estimate only when the caller can read them.
    const canRead = (projectId: string) => access.canRead(actor, projectId);
    return c.json(await roadmap.project(c.req.valid("param").projectId, canRead), 200);
  });

  app.openapi(allRoute, async (c) => {
    const { actor } = signedIn(c.get("identity"));
    const load = () => roadmap.all((projectId) => access.canRead(actor, projectId));
    // AI-708: polled every 60 s (5 s while a draft runs) at a median 38 reads. Kept per caller
    // for one value of the all-projects counter, a minute at most, as the inbox is (AI-707).
    const body = readCache
      ? await readCache.allProjects(`roadmap:${JSON.stringify(actor)}`, load)
      : await load();
    return c.json(body, 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerRoadmapRoutes(app, s.roadmap, s.deps.projectAccess, s.readCache);
