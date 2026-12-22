import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  EpicBreakdown,
  EpicBreakdownDecision,
  EpicBreakdownProposal,
  EpicBreakdownView,
  Run,
  Ticket,
  WaitingEpicBreakdown,
} from "@andy/contracts";
import type { EpicBreakdownService, RunService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import { streamChatTurn } from "./chat-sse";
import type { EpicDraftService } from "./epic-draft-service";
import type { RouteModule } from "./services";

/**
 * Epic breakdowns (AI-383, ADR-0155): a plan-epic agent task (`POST .../breakdown/agent-task`)
 * drafts a top-level epic's child tickets, or the owner submits them here or with MCP
 * `submit_epic_breakdown`; Andy approves (the tickets, in Ideas) or sends them back with a note.
 * Owner-only writes (`can`). MCP has the same controls (`tools-epic-breakdown.ts`).
 *
 * AI-527 (ADR-0205): `POST .../breakdown/draft` drafts directly on Claude when chat is on (the reply
 * streams as server-sent events and the draft is stored at once), else starts the agent task.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const TicketParams = z.object({
  projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/),
  ticketId: z.uuid(),
});
const errors = {
  400: json(ErrorBody, "Invalid request"),
  403: json(ErrorBody, "Only the owner"),
  404: json(ErrorBody, "No such project or ticket"),
  409: json(
    ErrorBody,
    "Not decidable, or the epic can't take a breakdown (not a top-level epic, milestone not approved, one waits or was approved)",
  ),
};

export const BreakdownDecisionResult = z.object({
  breakdown: EpicBreakdown,
  tickets: z.array(Ticket),
  /** AI-638: the split epics approval created on the milestone. */
  epics: z.array(Ticket),
  /** AI-894: the approval was queued; its tickets are created in the background. */
  queued: z.literal(true).optional(),
});

const path = "/api/projects/{projectId}/tickets/{ticketId}/breakdown";
const routes = {
  get: createRoute({
    ...secured,
    method: "get",
    path,
    request: { params: TicketParams },
    responses: {
      200: json(
        EpicBreakdownView,
        "The epic's breakdown (null: none yet) and whether drafting runs directly",
      ),
      404: errors[404],
    },
  }),
  propose: createRoute({
    ...secured,
    method: "post",
    path,
    request: {
      params: TicketParams,
      body: { content: { "application/json": { schema: EpicBreakdownProposal } }, required: true },
    },
    responses: { 201: json(EpicBreakdown, "Stored as a proposal for Andy"), ...errors },
  }),
  decide: createRoute({
    ...secured,
    method: "post",
    path: `${path}/decision`,
    request: {
      params: TicketParams,
      body: { content: { "application/json": { schema: EpicBreakdownDecision } }, required: true },
    },
    responses: {
      200: json(
        BreakdownDecisionResult,
        "Decided; on approval, tickets created and sent on to Ready or Up next (or kept in Ideas), and kept split epics created on the milestone",
      ),
      202: json(
        BreakdownDecisionResult,
        "Approval claimed and queued (AI-894): the breakdown is approving and its tickets are created in the background",
      ),
      ...errors,
    },
  }),
  startTask: createRoute({
    ...secured,
    method: "post",
    path: `${path}/agent-task`,
    request: { params: TicketParams },
    responses: {
      201: json(Run, "A plan-epic agent task started; its result waits for Andy"),
      ...errors,
      409: json(
        ErrorBody,
        "The epic can't take a breakdown, a task is in flight, or a cap is reached",
      ),
      422: json(ErrorBody, "No repo"),
      502: json(ErrorBody, "Couldn't start it: GitHub isn't connected"),
      503: json(ErrorBody, "Nowhere to run it: GitHub isn't connected"),
    },
  }),
  draft: createRoute({
    ...secured,
    method: "post",
    path: `${path}/draft`,
    request: { params: TicketParams },
    responses: {
      200: {
        content: { "text/event-stream": { schema: z.string() } },
        description:
          "Server-sent events, each `data` an EpicDraftStreamEvent: `text` as the reply streams, then one `result` (done: the new waiting draft; task: chat is off, an agent task started; failed), or one `error`",
      },
      ...errors,
      409: json(
        ErrorBody,
        "The epic can't take a breakdown, or it is already being drafted (another step's chat turn in the project is refused inside the stream, as an `error` event)",
      ),
    },
  }),
  waiting: createRoute({
    ...secured,
    method: "get",
    path: "/api/epic-breakdowns/waiting",
    responses: {
      200: json(z.array(WaitingEpicBreakdown), "Breakdowns waiting for Andy, every project"),
    },
  }),
};

export function registerEpicBreakdownRoutes(
  app: OpenAPIHono<AuthEnv>,
  breakdowns: EpicBreakdownService,
  runs: Pick<RunService, "requestEpicTask">,
  drafts: EpicDraftService | null,
): void {
  app.openapi(routes.startTask, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await runs.requestEpicTask(projectId, ticketId, actorOf(c.get("identity"))), 201);
  });
  app.openapi(routes.get, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const { breakdown } = await breakdowns.get(projectId, ticketId);
    const direct = drafts
      ? await drafts.status(projectId)
      : { on: false as const, reason: "direct drafting isn't set up in this deployment" };
    return c.json({ breakdown, direct }, 200);
  });
  app.openapi(routes.draft, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const actor = actorOf(c.get("identity"));
    if (!drafts) {
      // No direct path in this deployment: the agent task, answered as one result event.
      return streamChatTurn(c, "epic-chat", async () => {
        const run = await runs.requestEpicTask(projectId, ticketId, actor);
        return { kind: "task", runId: run.id, reason: "direct drafting isn't set up" };
      });
    }
    // Refusals known before any call answer as plain HTTP; the stream carries the rest.
    await drafts.check(projectId, ticketId, actor);
    return streamChatTurn(c, "epic-chat", (onEvent) =>
      drafts.draft(projectId, ticketId, actor, onEvent),
    );
  });
  app.openapi(routes.propose, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(
      await breakdowns.propose(
        projectId,
        ticketId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      201,
    );
  });
  app.openapi(routes.decide, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const decided = await breakdowns.decide(
      projectId,
      ticketId,
      c.req.valid("json"),
      actorOf(c.get("identity")),
    );
    return decided.queued ? c.json(decided, 202) : c.json(decided, 200);
  });
  app.openapi(routes.waiting, async (c) => c.json(await breakdowns.waiting(), 200));
}

/** Listed in `api-routes.ts` (AI-145); absent without a breakdown store. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.breakdowns) registerEpicBreakdownRoutes(app, s.breakdowns, s.runs, s.epicDrafts ?? null);
};
