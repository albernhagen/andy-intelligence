import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  PlanChange,
  PlanChangeAnswers,
  PlanChangeDecision,
  PlanChangeDraftRequest,
  PlanChangeDraftResult,
  PlanChangeView,
  WaitingPlanChange,
} from "@andy/contracts";
import { can, type PlanChangeService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { PlanChangeDraftService } from "./plan-change-draft-service";
import type { RouteModule } from "./services";

/**
 * Plan this change (AI-774, ADR-0311): read the project's plan change, draft it from the pending
 * section edits, answer its questions, approve it or send it back with a note (which redrafts),
 * or discard it (the edits stay). Owner-only (`edit_sections`), checked by the service; who may
 * read the project is checked first by the `/api` project-access middleware (AI-252). MCP has the
 * same controls (`mcp/tools-plan-change.ts`).
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const Params = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const errors = {
  400: json(ErrorBody, "Invalid request"),
  403: json(ErrorBody, "Only the owner"),
  404: json(ErrorBody, "No such project"),
  409: json(ErrorBody, "No edits to plan, a draft or approval is running, or nothing to decide"),
};
const body = <S extends z.ZodType>(schema: S) => ({
  content: { "application/json": { schema } },
  required: true,
});

export const PlanChangeDecisionResult = z.object({
  planChange: PlanChange,
  /** The redraft a send-back started; null on approval. */
  draft: PlanChangeDraftResult.nullable(),
});

const path = "/api/projects/{projectId}/plan-change";
const routes = {
  get: createRoute({
    ...secured,
    method: "get",
    path,
    request: { params: Params },
    responses: {
      200: json(PlanChangeView, "The plan change (null: none) and whether a draft can start"),
      ...errors,
    },
  }),
  draft: createRoute({
    ...secured,
    method: "post",
    path: `${path}/draft`,
    request: { params: Params, body: body(PlanChangeDraftRequest) },
    responses: {
      200: json(PlanChangeDraftResult, "Drafted, or why drafting stopped (edits kept)"),
      ...errors,
    },
  }),
  answer: createRoute({
    ...secured,
    method: "post",
    path: `${path}/answers`,
    request: { params: Params, body: body(PlanChangeAnswers) },
    responses: { 200: json(PlanChange, "Answers saved"), ...errors },
  }),
  decide: createRoute({
    ...secured,
    method: "post",
    path: `${path}/decision`,
    request: { params: Params, body: body(PlanChangeDecision) },
    responses: {
      200: json(
        PlanChangeDecisionResult,
        "Approved (docs PR, milestones, epics, tickets created), or sent back and redrafted",
      ),
      ...errors,
    },
  }),
  discard: createRoute({
    ...secured,
    method: "delete",
    path,
    request: { params: Params },
    responses: { 200: json(PlanChange, "Discarded; the edits stay"), ...errors },
  }),
  waiting: createRoute({
    ...secured,
    method: "get",
    path: "/api/plan-changes/waiting",
    responses: {
      200: json(
        z.array(WaitingPlanChange),
        "Plan changes waiting for Andy, one per project; empty for anyone but the owner",
      ),
    },
  }),
};

export function registerPlanChangeRoutes(
  app: OpenAPIHono<AuthEnv>,
  plans: PlanChangeService,
  drafts: PlanChangeDraftService,
): void {
  app.openapi(routes.get, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(await plans.view(projectId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(routes.draft, async (c) => {
    const { projectId } = c.req.valid("param");
    const { note } = c.req.valid("json");
    return c.json(await drafts.draft(projectId, actorOf(c.get("identity")), note ?? null), 200);
  });
  app.openapi(routes.answer, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(
      await plans.answer(projectId, c.req.valid("json"), actorOf(c.get("identity"))),
      200,
    );
  });
  app.openapi(routes.decide, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(
      await decidePlanChange(
        plans,
        drafts,
        projectId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      200,
    );
  });
  app.openapi(routes.discard, async (c) => {
    const { projectId } = c.req.valid("param");
    return c.json(await plans.discard(projectId, actorOf(c.get("identity"))), 200);
  });
  app.openapi(routes.waiting, async (c) => {
    // Owner-only, as every plan change control: anyone else gets an empty list.
    const actor = actorOf(c.get("identity"));
    const all = await plans.waiting();
    return c.json(
      all.filter((w) => can(actor, "edit_sections", w.projectId)),
      200,
    );
  });
}

/** Approve, or send back with a note: the redraft reads the note and the last draft. */
export async function decidePlanChange(
  plans: Pick<PlanChangeService, "approve" | "view">,
  drafts: Pick<PlanChangeDraftService, "draft">,
  projectId: string,
  decision: PlanChangeDecision,
  actor: Parameters<PlanChangeService["approve"]>[1],
): Promise<z.infer<typeof PlanChangeDecisionResult>> {
  if (decision.decision === "approved") {
    return { planChange: await plans.approve(projectId, actor), draft: null };
  }
  const draft = await drafts.draft(projectId, actor, decision.reason);
  const { planChange } = await plans.view(projectId, actor);
  // startDraft stored one before the turn, so there always is one here.
  if (!planChange) throw new Error("the plan change disappeared while redrafting");
  return { planChange, draft };
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.planChanges && s.planChangeDrafts) {
    registerPlanChangeRoutes(app, s.planChanges, s.planChangeDrafts);
  }
};
