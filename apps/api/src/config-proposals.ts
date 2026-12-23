import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  ConfigChange,
  ConfigDecisionRequest,
  ConfigDecisionResult,
  ConfigProposalSweep,
  ConfigScopeRequest,
  type ReviewFindingSource,
} from "@andy/contracts";
import { DomainError, type ConfigProposals, type ProjectReadCache } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { ProjectAccess } from "./project-access";
import type { RouteModule } from "./services";

/**
 * Pending config changes from repeated review findings (ADR-0097), under /api (Firebase sign-in
 * + allow-list), the same rules as the MCP tools and the UI. Andy sweeps a project on demand (since
 * AI-1118 its repeated problems wait for the next Improve run), lists what is pending, and accepts or rejects, one change or a file's group at once (AI-540).
 * Accepting has the App open a PR adding the text to the file (a kept path: Andy merges it); with
 * the watchdog queue it opens in the background (AI-897) and the inbox reads the change by id.
 */

/**
 * Until findings are stored (PR B of ADR-0097: a callback from the review workflow), the source
 * has none, so a sweep proposes nothing.
 */
export const noReviewFindings: ReviewFindingSource = {
  recent: () => Promise.resolve([]),
  forPull: () => Promise.resolve([]),
};

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const ChangeParams = z.object({ changeId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/) });
const ListQuery = z.object({
  projectId: z
    .string()
    .regex(/^[a-z][a-z0-9]{0,9}$/)
    .optional(),
  /** AI-567: `routed` lists those filed as platform-feedback tickets instead of pending ones. */
  status: z.enum(["pending", "routed"]).optional(),
});

const decideRoute = (decision: "accept" | "reject") =>
  createRoute({
    ...secured,
    method: "post",
    path: `/api/config-changes/{changeId}/${decision}`,
    request: { params: ChangeParams },
    responses: {
      200: json(
        ConfigChange,
        decision === "accept"
          ? "Accepted; the App opened a PR adding the text (`pullRequest`), Andy merges it. AI-897: with the queue, still pending with `prOpening` set while the PR opens in the background"
          : "Rejected",
      ),
      403: json(ErrorBody, "Only the owner decides config changes"),
      409: json(ErrorBody, "Not pending, or the PR's branch already exists"),
      422: json(ErrorBody, "Unknown config change, or the project has no repo with the App"),
      503: json(ErrorBody, "GitHub isn't connected"),
    },
  });

const routes = {
  list: createRoute({
    ...secured,
    method: "get",
    path: "/api/config-changes",
    request: { query: ListQuery },
    responses: {
      200: json(
        z.array(ConfigChange),
        "Every pending config change (of one project), newest first; with status=routed, the latest 50 filed as platform feedback (AI-567)",
      ),
      422: json(ErrorBody, "Unknown project"),
    },
  }),
  sweep: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/config-proposals/sweep",
    request: { params: ProjectParams },
    responses: {
      200: json(
        ConfigProposalSweep,
        "Repeated problems saved for the next Improve run or already waiting (none applied); throttled within a minute",
      ),
      422: json(ErrorBody, "Unknown project"),
    },
  }),
  decide: createRoute({
    ...secured,
    method: "post",
    path: "/api/config-changes/decide",
    request: {
      body: { content: { "application/json": { schema: ConfigDecisionRequest } }, required: true },
    },
    responses: {
      200: json(
        ConfigDecisionResult,
        "Decided; an accept opened one App PR adding every rule (`pullRequest`), Andy merges it. AI-897: with the queue, `queued` and the changes still pending with `prOpening` set while it opens",
      ),
      403: json(ErrorBody, "Only the owner decides config changes"),
      409: json(ErrorBody, "One isn't pending, or the PR's branch already exists"),
      422: json(
        ErrorBody,
        "Unknown change, more than one project or file, or no repo with the App",
      ),
      503: json(ErrorBody, "GitHub isn't connected"),
    },
  }),
  scope: createRoute({
    ...secured,
    method: "post",
    path: "/api/config-changes/{changeId}/scope",
    request: {
      params: ChangeParams,
      body: { content: { "application/json": { schema: ConfigScopeRequest } }, required: true },
    },
    responses: {
      200: json(
        ConfigChange,
        "Rerouted (AI-567): platform files its platform-feedback ticket now; project keeps it pending for Accept, or reopens a routed one",
      ),
      403: json(ErrorBody, "Only the owner decides config changes"),
      409: json(ErrorBody, "Locked scope, decided, or the platform project's own"),
      422: json(ErrorBody, "Unknown config change"),
    },
  }),
  get: createRoute({
    ...secured,
    method: "get",
    path: "/api/config-changes/{changeId}",
    request: { params: ChangeParams },
    responses: {
      200: json(
        ConfigChange,
        "One config change (AI-897: the inbox reads it while its PR opens in the background)",
      ),
      422: json(ErrorBody, "Unknown config change"),
    },
  }),
  accept: decideRoute("accept"),
  reject: decideRoute("reject"),
};

export function registerConfigProposalRoutes(
  app: OpenAPIHono<AuthEnv>,
  proposals: ConfigProposals,
  access: ProjectAccess,
  readCache: ProjectReadCache | null = null,
): void {
  app.openapi(routes.list, async (c) => {
    const { projectId, status } = c.req.valid("query");
    const load = () =>
      status === "routed" ? proposals.listRouted(projectId) : proposals.listPending(projectId);
    // AI-708: the shell polls this every 60 s at 10 reads. Kept per caller and query for one
    // value of the all-projects counter (every config-change write moves it), a minute at most.
    const view = `config-changes:${JSON.stringify([actorOf(c.get("identity")), projectId ?? null, status ?? null])}`;
    const body = readCache ? await readCache.allProjects(view, load) : await load();
    return c.json(body, 200);
  });

  app.openapi(routes.get, async (c) => {
    const { changeId } = c.req.valid("param");
    const change = await proposals.get(changeId);
    // An unreadable project's change looks the same as an unknown one.
    if (change.projectId && !(await access.canRead(actorOf(c.get("identity")), change.projectId))) {
      throw new DomainError("invalid_reference", `config change ${changeId} not found`);
    }
    return c.json(change, 200);
  });

  app.openapi(routes.scope, async (c) => {
    const { changeId } = c.req.valid("param");
    const { scope } = c.req.valid("json");
    return c.json(await proposals.setScope(changeId, scope, actorOf(c.get("identity"))), 200);
  });

  app.openapi(routes.sweep, async (c) =>
    c.json(await proposals.sweep(c.req.valid("param").projectId), 200),
  );

  app.openapi(routes.decide, async (c) => {
    const { ids, decision } = c.req.valid("json");
    const result = await proposals.decideMany(
      ids,
      decision === "accept" ? "accepted" : "rejected",
      actorOf(c.get("identity")),
    );
    return c.json(result, 200);
  });

  app.openapi(routes.accept, async (c) => {
    const { changeId } = c.req.valid("param");
    return c.json(await proposals.decide(changeId, "accepted", actorOf(c.get("identity"))), 200);
  });

  app.openapi(routes.reject, async (c) => {
    const { changeId } = c.req.valid("param");
    return c.json(await proposals.decide(changeId, "rejected", actorOf(c.get("identity"))), 200);
  });
}

/** Listed in `api-routes.ts` (AI-145); absent when the config-change store is not configured. */
export const apiRoutes: RouteModule = (app, s) => {
  if (s.configProposals)
    registerConfigProposalRoutes(app, s.configProposals, s.deps.projectAccess, s.readCache);
};
