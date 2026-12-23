import type { CriticalBlockersReader } from "./critical-blockers";
import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  AutonomyChoice,
  NewProject,
  AskedQuestion,
  ProjectSettings,
  NewTicket,
  Project,
  Question,
  QuestionId,
  Stage,
  Ticket,
  TicketEvent,
  TicketCost,
  TicketKey,
  TicketFields,
  Timestamp,
  WaitingMerges,
  DependencyAlerts,
  SystemReviewAlert,
  CriticalBlocker,
  SectionProposalRow,
} from "@andy/contracts";
import {
  matchesTicketFilter,
  type ProjectReadCache,
  type ProjectService,
  type RunService,
  type TicketService,
  type TicketSnapshots,
  type WaitingMergesReader,
  type DependencyAlertsReader,
  type SystemReviewAlertsReader,
  NO_DEPENDENCY_ALERTS,
  MAX_UP_NEXT_BATCH,
  sectionProposalRow,
  withoutCovered,
} from "@andy/domain";
import type { WorkTracker } from "@andy/contracts";
import { actorOf, signedIn, type AuthEnv } from "./auth";
import { registerWorkerRoutes } from "./worker";
import { costOfTicket } from "./ticket-cost";
import type { RouteModule } from "./services";

/** Ticket core REST API (M1.2: Ticket core). Every caller here is Andy (allow-list), so actor = actorOf(c.get("identity")). */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const ok = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const errors = {
  400: ok(ErrorBody, "Invalid request"),
  404: ok(ErrorBody, "Not found"),
  409: ok(ErrorBody, "Conflict"),
  422: ok(ErrorBody, "Rule violation"),
};
const body = <S extends z.ZodType>(schema: S) => ({
  body: { content: { "application/json": { schema } }, required: true },
});

// Ids are checked before they reach storage paths: a project id is its lowercased key, a
// ticket id is a UUID, a question id is a UUID or a run's `<runId>-q<n>` (`QuestionId`).
// Anything else is a 400, never a storage error.
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const TicketParams = ProjectParams.extend({ ticketId: z.uuid() });
const QuestionParams = z.object({ questionId: QuestionId });

/** Callers can't set derived fields; the domain computes them. */
const CreateTicket = NewTicket.omit({
  dorStatus: true,
  needsAttention: true,
  needsYouReason: true,
}).extend({
  /** Skip Ideas: this also starts refine (ADR-0075). */
  upNext: z.boolean().default(false),
  /** AI-1150: mark it Urgent as it is made (owner only); recorded as an edit in its history. */
  urgent: z.boolean().default(false),
});
const PatchTicket = TicketFields.omit({
  dorStatus: true,
  // ADR-0131: a milestone is attached only through the milestone routes (owner, logged).
  milestoneId: true,
  archived: true,
  upNextRank: true,
  upNextAt: true,
  sentBackReason: true,
  refineAssumptions: true,
  // ADR-0177: only the run service writes why a failed task flagged the ticket.
  needsYouReason: true,
  // ADR-0239: only a verify verdict's move records how it was verified.
  verification: true,
  // AI-899: only the run service queues a start.
  queuedStep: true,
  queuedAt: true,
  // AI-858: only the integrator's result records an epic's e2e verdict.
  e2e: true,
}).extend({
  ifUpdatedAt: Timestamp.optional(),
});
const MoveStage = z.object({
  to: Stage,
  force: z.boolean().default(false),
  reason: z.string().nullable().default(null),
});
const UpNext = z.object({
  upNext: z.boolean(),
  rank: z
    .string()
    .regex(/^\d{10}(\.\d*[1-9])?$/)
    .nullable()
    .default(null),
});
/** AI-999: several Ideas to Up next at once, in this order. */
const UpNextMany = z.object({
  ticketIds: z.array(z.uuid()).min(1).max(MAX_UP_NEXT_BATCH),
});
const UpNextManyResult = z.object({
  moved: z.array(Ticket),
  skipped: z.array(
    z.object({
      ticketId: z.string(),
      key: z.string().nullable(),
      reason: z.enum(["not_found", "not_in_backlog", "already_up_next", "changed"]),
    }),
  ),
});
const AssumptionParams = TicketParams.extend({
  assumptionId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
});
const CancelTicket = z.object({ reason: z.string().nullable().default(null) });
const ArchiveTicket = z.object({ archived: z.boolean().default(true) });
const Comment = z.object({ body: z.string().min(1) });
const Answer = z.object({
  answer: z.string().min(1),
  /**
   * AI-1055: the merged sibling question ids the inbox showed with it; the answer is also recorded
   * on each of them that the server's own rule still merges with it.
   */
  siblings: z.array(z.string().min(1)).max(20).optional(),
});
const Readiness = z.object({ met: z.boolean(), missing: z.array(z.string()) });
const NeedsYou = z.object({
  questions: z.array(Question),
  tickets: z.array(Ticket),
  /** AI-218: clean PRs the merge mode leaves for Andy, in the order they should merge. */
  waitingMerges: WaitingMerges,
  /** AI-498: open high and critical dependency alerts on project repos, with what to do. */
  dependencyAlerts: DependencyAlerts.default(NO_DEPENDENCY_ALERTS),
  /** AI-591: review types that went stale, failed, or left high/critical findings open 7+ days. */
  systemReviewAlerts: z.array(SystemReviewAlert).default([]),
  /** AI-901: halting blockers with no row of their own, pinned first ("Blocking all work"). */
  criticalBlockers: z.array(CriticalBlocker).default([]),
  /** AI-778: one row per project with weekly-review section proposals waiting. */
  sectionProposals: z.array(SectionProposalRow).default([]),
  /**
   * AI-1051: per flagged ticket id, the open tickets whose `blockedBy` names it (at most
   * `WAITING_BEHIND_MAX` each): the inbox ranks its decisions by them.
   */
  waitingBehind: z
    .record(z.string(), z.array(z.object({ ticketId: z.string(), projectId: z.string() })))
    .default({}),
});
const BoolQuery = z
  .enum(["true", "false"])
  .transform((v) => v === "true")
  .optional();
const TicketQuery = z.object({
  stage: Stage.optional(),
  needsAttention: BoolQuery,
  archived: BoolQuery,
});

const TicketWithCost = Ticket.extend({ cost: TicketCost });

const secured = { security: [{ bearer: [] }] };

const routes = {
  listProjects: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects",
    responses: { 200: ok(z.array(Project), "Projects") },
  }),
  createProject: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects",
    request: body(NewProject),
    responses: { 201: ok(Project, "Created"), ...errors },
  }),
  getProject: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}",
    request: { params: ProjectParams },
    responses: { 200: ok(Project, "Project"), ...errors },
  }),
  patchProject: createRoute({
    ...secured,
    method: "patch",
    path: "/api/projects/{projectId}",
    request: { params: ProjectParams, ...body(ProjectSettings) },
    responses: { 200: ok(Project, "Updated"), ...errors },
  }),
  // AI-776 (ADR-0277): one Autonomy level sets every automation switch in one settings change.
  putAutonomy: createRoute({
    ...secured,
    method: "put",
    path: "/api/projects/{projectId}/autonomy",
    request: { params: ProjectParams, ...body(AutonomyChoice) },
    responses: { 200: ok(Project, "Updated"), ...errors },
  }),
  listTickets: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/tickets",
    request: { params: ProjectParams, query: TicketQuery },
    responses: { 200: ok(z.array(Ticket), "Tickets, by rank"), ...errors },
  }),
  createTicket: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets",
    request: { params: ProjectParams, ...body(CreateTicket) },
    responses: { 201: ok(Ticket, "Created in backlog"), ...errors },
  }),
  getTicket: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/tickets/{ticketId}",
    request: { params: TicketParams },
    responses: { 200: ok(TicketWithCost, "Ticket with its cost totals"), ...errors },
  }),
  getTicketByKey: createRoute({
    ...secured,
    method: "get",
    path: "/api/tickets/{key}",
    request: { params: z.object({ key: TicketKey }) },
    responses: { 200: ok(TicketWithCost, "Ticket with its cost totals"), ...errors },
  }),
  patchTicket: createRoute({
    ...secured,
    method: "patch",
    path: "/api/projects/{projectId}/tickets/{ticketId}",
    request: { params: TicketParams, ...body(PatchTicket) },
    responses: { 200: ok(Ticket, "Updated"), ...errors },
  }),
  readiness: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/tickets/{ticketId}/readiness",
    request: { params: TicketParams },
    responses: { 200: ok(Readiness, "Ready checklist check"), ...errors },
  }),
  moveStage: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/stage",
    request: { params: TicketParams, ...body(MoveStage) },
    responses: { 200: ok(Ticket, "Moved"), ...errors },
  }),
  setUpNext: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/up-next",
    request: { params: TicketParams, ...body(UpNext) },
    responses: { 200: ok(Ticket, "Moved between Ideas and Up next, or reordered"), ...errors },
  }),
  setUpNextMany: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/up-next",
    request: { params: ProjectParams, ...body(UpNextMany) },
    responses: {
      200: ok(UpNextManyResult, "Moved what could move to Up next; the rest, with why"),
      ...errors,
    },
  }),
  promoteAssumption: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/assumptions/{assumptionId}/promote",
    request: { params: AssumptionParams },
    responses: { 201: ok(Question, "The assumption is now an open question"), ...errors },
  }),
  acceptAssumption: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/assumptions/{assumptionId}/accept",
    request: { params: AssumptionParams },
    responses: {
      200: ok(Ticket, "The held gap stands as an assumption; the ticket is re-checked for Ready"),
      ...errors,
    },
  }),
  cancelTicket: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/cancel",
    request: { params: TicketParams, ...body(CancelTicket) },
    responses: { 200: ok(Ticket, "Cancelled; runs in flight stopped first"), ...errors },
  }),
  recomputeEpicStage: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/recompute-stage",
    request: { params: TicketParams },
    responses: {
      200: ok(Ticket, "The epic's stage recomputed from its tickets; its epic_sync flag cleared"),
      ...errors,
    },
  }),
  archiveTicket: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/archive",
    request: { params: TicketParams, ...body(ArchiveTicket) },
    responses: { 200: ok(Ticket, "Archived or unarchived"), ...errors },
  }),
  listEvents: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/tickets/{ticketId}/events",
    request: { params: TicketParams },
    responses: { 200: ok(z.array(TicketEvent), "History, oldest first"), ...errors },
  }),
  addComment: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/comments",
    request: { params: TicketParams, ...body(Comment) },
    responses: { 201: ok(TicketEvent, "Comment added"), ...errors },
  }),
  listTicketQuestions: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/tickets/{ticketId}/questions",
    request: { params: TicketParams },
    responses: { 200: ok(z.array(Question), "Questions, oldest first"), ...errors },
  }),
  askQuestion: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/questions",
    request: { params: TicketParams, ...body(AskedQuestion) },
    responses: { 201: ok(Question, "Asked; ticket flagged Needs-you"), ...errors },
  }),
  answerQuestion: createRoute({
    ...secured,
    method: "post",
    path: "/api/questions/{questionId}/answer",
    request: { params: QuestionParams, ...body(Answer) },
    responses: { 200: ok(Question, "Answered"), ...errors },
  }),
  needsYou: createRoute({
    ...secured,
    method: "get",
    path: "/api/needs-you",
    responses: { 200: ok(NeedsYou, "Open questions and flagged tickets") },
  }),
};

const notFound = (what: string) => ({ error: `${what} not found` });

export function registerTicketRoutes(
  app: OpenAPIHono<AuthEnv>,
  tracker: WorkTracker,
  service: TicketService,
  projects: ProjectService,
  runs: RunService,
  readCache: ProjectReadCache | null = null,
  snapshots: TicketSnapshots | null = null,
  waiting: Pick<WaitingMergesReader, "read"> | null = null,
  alerts: Pick<DependencyAlertsReader, "read"> | null = null,
  reviewAlerts: {
    reader: Pick<SystemReviewAlertsReader, "read">;
    canRead: (actor: ReturnType<typeof actorOf>, projectId: string) => Promise<boolean>;
  } | null = null,
  blockers: Pick<CriticalBlockersReader, "read"> | null = null,
  blockersCanRead: (
    actor: ReturnType<typeof actorOf>,
    projectId: string,
  ) => Promise<boolean> = () => Promise.resolve(true),
): void {
  const withCost = async (t: Ticket) => ({ ...t, cost: await costOfTicket(runs, t) });

  app.openapi(routes.listProjects, async (c) => c.json(await tracker.listProjects(), 200));

  app.openapi(routes.createProject, async (c) =>
    c.json(await projects.register(c.req.valid("json"), actorOf(c.get("identity"))), 201),
  );

  app.openapi(routes.getProject, async (c) => {
    const project = await tracker.getProject(c.req.valid("param").projectId);
    return project ? c.json(project, 200) : c.json(notFound("project"), 404);
  });

  // Settings (ADR-0054: autoRefine; ADR-0063: autoBuild, buildEnabled, recorded with the
  // signed-in email). An unknown project is a WorkTracker not_found → 404.
  app.openapi(routes.patchProject, async (c) =>
    c.json(
      await projects.update(
        c.req.valid("param").projectId,
        c.req.valid("json"),
        signedIn(c.get("identity")),
      ),
      200,
    ),
  );

  // The settings page may loosen merge mode with a level; MCP `set_setting` `autonomy` may not (ADR-0124).
  app.openapi(routes.putAutonomy, async (c) =>
    c.json(
      await projects.setAutonomy(
        c.req.valid("param").projectId,
        c.req.valid("json").level,
        signedIn(c.get("identity")),
        { onlyTighten: false },
      ),
      200,
    ),
  );

  app.openapi(routes.listTickets, async (c) => {
    const { projectId } = c.req.valid("param");
    if (!(await tracker.getProject(projectId))) return c.json(notFound("project"), 404);
    const query = c.req.valid("query");
    // AI-222: an unchanged list is the project read plus one version read. AI-317: a changed one
    // reads only the tickets changed since, through the snapshot the board shares.
    const list = async (version?: number) =>
      snapshots && version !== undefined
        ? (await snapshots.tickets(projectId, version)).filter((t) => matchesTicketFilter(t, query))
        : tracker.listTickets(projectId, query);
    const tickets = readCache
      ? await readCache.get(projectId, `tickets:${JSON.stringify(query)}`, list)
      : await list();
    return c.json(tickets, 200);
  });

  app.openapi(routes.createTicket, async (c) => {
    const { projectId } = c.req.valid("param");
    const { upNext, urgent, ...input } = c.req.valid("json");
    return c.json(
      await service.create(projectId, input, actorOf(c.get("identity")), { upNext, urgent }),
      201,
    );
  });

  app.openapi(routes.getTicket, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const ticket = await tracker.getTicket(projectId, ticketId);
    return ticket ? c.json(await withCost(ticket), 200) : c.json(notFound("ticket"), 404);
  });

  // Readable links (AI-7): the UI routes by key, e.g. /p/ai/t/AI-2. Reads the project's
  // tickets, like MCP `status` (cost note: ARCHITECTURE §7.1).
  app.openapi(routes.getTicketByKey, async (c) =>
    c.json(await withCost(await service.findByKey(c.req.valid("param").key)), 200),
  );

  app.openapi(routes.patchTicket, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const { ifUpdatedAt, ...fields } = c.req.valid("json");
    return c.json(
      await service.update(projectId, ticketId, fields, actorOf(c.get("identity")), ifUpdatedAt),
      200,
    );
  });

  app.openapi(routes.readiness, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await service.readiness(projectId, ticketId), 200);
  });

  app.openapi(routes.moveStage, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const { to, force, reason } = c.req.valid("json");
    return c.json(
      await service.move(projectId, ticketId, to, actorOf(c.get("identity")), { force, reason }),
      200,
    );
  });

  app.openapi(routes.setUpNext, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(
      await service.setUpNext(projectId, ticketId, c.req.valid("json"), actorOf(c.get("identity"))),
      200,
    );
  });

  app.openapi(routes.setUpNextMany, async (c) => {
    const { projectId } = c.req.valid("param");
    const { ticketIds } = c.req.valid("json");
    return c.json(
      await service.setUpNextMany(projectId, ticketIds, actorOf(c.get("identity"))),
      200,
    );
  });

  app.openapi(routes.promoteAssumption, async (c) => {
    const { projectId, ticketId, assumptionId } = c.req.valid("param");
    return c.json(
      await service.promoteAssumption(
        projectId,
        ticketId,
        assumptionId,
        actorOf(c.get("identity")),
      ),
      201,
    );
  });

  app.openapi(routes.acceptAssumption, async (c) => {
    const { projectId, ticketId, assumptionId } = c.req.valid("param");
    return c.json(
      await service.acceptAssumption(projectId, ticketId, assumptionId, actorOf(c.get("identity"))),
      200,
    );
  });

  app.openapi(routes.cancelTicket, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const { reason } = c.req.valid("json");
    return c.json(
      await service.cancel(projectId, ticketId, actorOf(c.get("identity")), reason),
      200,
    );
  });

  // AI-865: an `epic_sync` flag's button.
  app.openapi(routes.recomputeEpicStage, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(
      await service.recomputeEpicStage(projectId, ticketId, actorOf(c.get("identity"))),
      200,
    );
  });

  app.openapi(routes.archiveTicket, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const { archived } = c.req.valid("json");
    return c.json(
      await service.archive(projectId, ticketId, archived, actorOf(c.get("identity"))),
      200,
    );
  });

  app.openapi(routes.listEvents, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await service.history(projectId, ticketId), 200);
  });

  app.openapi(routes.addComment, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(
      await service.comment(
        projectId,
        ticketId,
        c.req.valid("json").body,
        actorOf(c.get("identity")),
      ),
      201,
    );
  });

  app.openapi(routes.listTicketQuestions, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    if (!(await tracker.getTicket(projectId, ticketId))) return c.json(notFound("ticket"), 404);
    return c.json(await tracker.listQuestions({ projectId, ticketId }), 200);
  });

  app.openapi(routes.askQuestion, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(
      await service.ask(projectId, ticketId, c.req.valid("json"), actorOf(c.get("identity"))),
      201,
    );
  });

  app.openapi(routes.answerQuestion, async (c) => {
    // The channel is set by the route, not the caller, so history can't claim a channel the
    // request didn't use. MCP tools (M1.4) answer with "mcp".
    const { answer, siblings } = c.req.valid("json");
    // AI-527: the last required answer on an epic breakdown redrafts it directly before answering.
    c.get("extendDeadline")?.();
    return c.json(
      await service.answer(
        c.req.valid("param").questionId,
        answer,
        "ui",
        actorOf(c.get("identity")),
        { siblings: siblings ?? [] },
      ),
      200,
    );
  });

  app.openapi(routes.needsYou, async (c) => {
    const actor = actorOf(c.get("identity"));
    const load = async () => {
      const [inbox, waitingMerges, dependencyAlerts, systemReviewAlerts, projectList] =
        await Promise.all([
          service.needsYou(),
          waiting ? waiting.read() : { merges: [], truncated: false },
          alerts ? alerts.read() : NO_DEPENDENCY_ALERTS,
          reviewAlerts ? reviewAlerts.reader.read((p) => reviewAlerts.canRead(actor, p)) : [],
          tracker.listProjects(),
        ]);
      // AI-778: projects the viewer can read; the row holds section ids only, never proposal text.
      const readable = await Promise.all(projectList.map((p) => blockersCanRead(actor, p.id)));
      const sectionProposals = projectList
        .filter((_, i) => readable[i])
        .flatMap((p) => sectionProposalRow(p) ?? []);
      // AI-901: after the merges, so a held repo whose fix PR waits is that PR's row.
      const criticalBlockers = blockers
        ? await blockers.read((p) => blockersCanRead(actor, p), waitingMerges.merges)
        : [];
      // AI-1051: only waiting tickets in projects the viewer can read.
      const readableIds = new Set(projectList.filter((_, i) => readable[i]).map((p) => p.id));
      const waitingBehind = Object.fromEntries(
        Object.entries(inbox.waitingBehind).flatMap(([id, list]) => {
          const shown = list.filter((w) => readableIds.has(w.projectId));
          return shown.length > 0 ? [[id, shown]] : [];
        }),
      );
      return {
        // AI-1066: a ticket a project stalled row covers is that row's, not a row of its own.
        ...withoutCovered(inbox, criticalBlockers),
        waitingBehind,
        waitingMerges,
        dependencyAlerts,
        systemReviewAlerts,
        criticalBlockers,
        sectionProposals,
      };
    };
    // AI-707: the inbox polls this every 5 s. Kept per caller for one value of the all-projects
    // counter, so an unchanged poll reads that counter only. A minute at most: merge queues,
    // checks on GitHub and review alerts change without a bump.
    const view = `needs-you:${JSON.stringify(actor)}`;
    const body = readCache ? await readCache.allProjects(view, load) : await load();
    return c.json(body, 200);
  });
  registerWorkerRoutes(app, service);
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerTicketRoutes(
    app,
    s.tracker,
    s.service,
    s.projects,
    s.runs,
    s.readCache,
    s.snapshots,
    s.waitingMerges,
    s.dependencyAlerts,
    s.systemReviewAlerts
      ? {
          reader: s.systemReviewAlerts,
          canRead: (actor, projectId) => s.deps.projectAccess.canRead(actor, projectId),
        }
      : null,
    s.criticalBlockers,
    (actor, projectId) => s.deps.projectAccess.canRead(actor, projectId),
  );
