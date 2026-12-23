import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CostTotals,
  GroupAttention,
  Size,
  Stage,
  TicketType,
  type WorkTracker,
} from "@andy/contracts";
import {
  ProjectTickets,
  readEpicRollup,
  type EpicRollup as EpicRollupValue,
  type TicketCosts,
} from "@andy/domain";
import type { AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/** An epic's children and roll-up (AI-85); cost from the stored totals (AI-455). Read-only, signed-in. */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const TicketParams = z.object({
  projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/),
  ticketId: z.uuid(),
});

export const EpicRollup = z
  .object({
    children: z.array(
      z.object({
        id: z.string(),
        key: z.string(),
        title: z.string(),
        type: TicketType.nullable(),
        stage: Stage,
        size: Size.nullable(),
        openBlockers: z.array(z.string()),
      }),
    ),
    progress: z.object({ done: z.number().int(), total: z.number().int() }),
    cost: CostTotals.extend({ estimatedCostUsd: z.number() }),
    costedChildren: z.number().int(),
    partial: z.boolean(),
    attention: GroupAttention,
  })
  .openapi("EpicRollup") satisfies z.ZodType<EpicRollupValue>;

const epicRoute = createRoute({
  security: [{ bearer: [] }],
  method: "get",
  path: "/api/projects/{projectId}/tickets/{ticketId}/epic",
  request: { params: TicketParams },
  responses: {
    200: json(EpicRollup, "The epic's children in dependency order, progress and cost"),
    400: json(ErrorBody, "Invalid request"),
    404: json(ErrorBody, "Not found"),
    422: json(ErrorBody, "The ticket isn't an epic"),
  },
});

export function registerEpicRoutes(
  app: OpenAPIHono<AuthEnv>,
  tracker: WorkTracker,
  costs: Pick<TicketCosts, "forTickets">,
  /** AI-318: the project's tickets through the snapshot. */
  projectTickets: ProjectTickets = new ProjectTickets(tracker),
): void {
  app.openapi(epicRoute, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const epic = await tracker.getTicket(projectId, ticketId);
    if (!epic) return c.json({ error: "ticket not found" }, 404);
    const tickets = await projectTickets.list(projectId);
    const rollup = await readEpicRollup(
      epic,
      tickets,
      (p, ids) => costs.forTickets(p, ids),
      (p) => projectTickets.list(p).catch(() => []),
    );
    return c.json(rollup, 200);
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerEpicRoutes(app, s.tracker, s.costs, s.tickets);
