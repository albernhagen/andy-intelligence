import { TicketKey, notFound, projectIdFor, type EventActor } from "@andy/contracts";
import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { actorOf, type AuthEnv } from "./auth";

/**
 * One project-access check for every API route and MCP tool that names a project (AI-252: M8.3).
 * A project the caller can't read looks the same as one that doesn't exist: 404 on the API, a
 * "not found" tool error on MCP, never 403. A route or tool names its project in its path or
 * input; the rest are listed below as cross-project, and anything else is refused (fail closed).
 * Today every allow-listed caller is the owner.
 */
export interface ProjectAccess {
  canRead(actor: EventActor, projectId: string): Promise<boolean>;
}

/**
 * Today's rule, passed explicitly by `main.ts` and the tests (there is no default): one owner, so
 * every caller past the allow-list reads every project.
 */
export function ownerOnlyAccess(): ProjectAccess {
  return { canRead: () => Promise.resolve(true) };
}

/**
 * `/api` routes that name no project in their path, each with what it reads and any
 * check its handler makes. "Not filtered yet" marks one that returns rows of projects the caller
 * can't read, even when `canRead` filters its other rows. Any other route without a project in
 * its path is refused.
 */
export const CROSS_PROJECT_ROUTES: Readonly<Record<string, string>> = {
  "GET /api/baseline/rollouts":
    "Platform files rollouts (AI-1057), every managed project's state: readable projects only (canRead, enforced before any read).",
  "GET /api/config-changes": "Pending changes of every project. Not filtered yet.",
  "GET /api/dashboard": "Every project's counts: readable projects only (canRead, enforced).",
  "GET /api/github": "GitHub App connection: owner only.",
  "GET /api/github/manifest": "GitHub App setup: owner only.",
  "GET /api/github/repos":
    "Add project's repo picker (AI-562): owner only (`register_project`, enforced); lists every project's repos.",
  "GET /api/me": "The caller's own identity: nothing to filter.",
  "GET /api/needs-you":
    "Every project's inbox. Not filtered yet: tickets, questions, waiting merges and dependency alerts. Readable projects only (canRead, enforced): blockers (AI-901), review alerts, section proposals and the tickets waiting behind one.",
  "GET /api/notify/email": "Needs-you email setting: owner only.",
  "GET /api/epic-breakdowns/waiting": "Every project's waiting epic breakdown. Not filtered yet.",
  "GET /api/plan-changes/waiting":
    "Every project's waiting plan change (AI-774): the owner's only; anyone else gets an empty list.",
  "GET /api/now":
    "The inbox's Now strip over every project's board (AI-545; a `project` query is checked), as GET /api/work. Not filtered yet.",
  "GET /api/projects": "Every project. Not filtered yet.",
  "GET /api/roadmap": "Every project's roadmap: readable projects only (canRead, enforced).",
  "GET /api/tolerance-review":
    "Tolerance limits review (AI-1250) over every project's weekly outcomes: readable projects only (canRead, enforced).",
  "POST /api/tolerance-review/accept":
    "Accept a tolerance limit (AI-1250) on the readable projects: change_project_settings on each, checked before any write.",
  "GET /api/routing": "Every project's routing (a `projectId` query is checked). Not filtered yet.",
  "GET /api/routing/changes":
    "Global routing's change log (AI-275): owner only (`change_routing`, enforced).",
  "GET /api/work": "Every project's open tickets (a `project` query is checked). Not filtered yet.",
  "GET /api/quota": "Subscription quota: owner only.",
  "GET /api/task-evals":
    "Task eval runs (AI-700), platform-wide over every project's cases: owner only (`start_task_evals`, enforced).",
  "POST /api/task-evals":
    "Start a task eval run (AI-700): owner only (`start_task_evals`, enforced); the cases name their projects.",
  "GET /api/improve-runs":
    "Every project's Improve runs (AI-1119): readable projects only (canRead, enforced before any run is read).",
  "GET /api/system-reviews":
    "Every project's review state (AI-584): readable projects only (canRead, enforced).",
  "POST /api/config-changes/decide":
    "The named changes of one project (AI-540: Accept all; refused across projects): owner only (`decide_config_change`, enforced).",
  "GET /api/config-changes/:changeId":
    "One change (AI-897): its project readable (canRead, enforced), else the same 422 as unknown.",
  "POST /api/config-changes/:changeId/accept":
    "One change: owner only (`decide_config_change`, enforced).",
  "POST /api/config-changes/:changeId/reject":
    "One change: owner only (`decide_config_change`, enforced).",
  "POST /api/config-changes/:changeId/scope":
    "One change (AI-567): owner only (`change_project_settings`, enforced); a platform route files into project AI as the owner.",
  "POST /api/needs-you/do-all/preview":
    "Do all's rows (AI-925; AI-1222: or a whole `section`): a body `projectId` is checked; without one every project's group, each project owner only (`requireCan` per project, enforced).",
  "POST /api/needs-you/do-all/run":
    "Runs Do all (AI-925; AI-1222: or a whole `section`, each id through its own group): a body `projectId` is checked; owner only, per project and per row (`requireCan`, enforced).",
  "POST /api/github/connect": "GitHub App setup: owner only.",
  "POST /api/notify/email/test":
    "Needs-you email test send: owner only (`send_test_email`, enforced).",
  "PATCH /api/notify/email/digest":
    "Daily digest settings (AI-558): owner only (`change_email_settings`, enforced).",
  "POST /api/notify/email/digest/send":
    "Daily digest send now, every project's waiting items to the owner (AI-558): owner only (`send_test_email`, enforced).",
  "POST /api/oauth/approve": "The caller's own MCP grant: nothing to filter.",
  "GET /api/push": "Phone notifications (AI-792): the caller's own devices; nothing per project.",
  "POST /api/push/subscribe":
    "Phone notifications (AI-792): stores a device for the caller (uid from the session); no project.",
  "POST /api/push/unsubscribe":
    "Phone notifications (AI-792): deletes the caller's own device only; no project.",
  "POST /api/push/test":
    "Phone notifications (AI-792): a test push to the caller's own devices, 5 an hour; no project.",
  "POST /api/projects": "Creates a project: owner only.",
  "POST /api/questions/:questionId/answer":
    "One question: owner only (`answer_question`, enforced).",
  "POST /api/quota/clear": "Subscription quota: owner only.",
  "POST /api/routing/changes/:changeId/revert":
    "Reverts a global or project routing change (AI-275): the change's project is checked with canRead.",
  "PUT /api/routing": "Global model routing: owner only.",
  "GET /api/models/catalog": "The model catalog (AI-477): global, nothing per project to filter.",
  "PUT /api/models/catalog/:modelId/price":
    "Corrects a catalog price: owner only (`change_routing`, enforced); no project.",
  "GET /api/models/catalog/changes": "The model catalog's change log: global, no project.",
  "GET /api/spend-caps": "The global spend caps (AI-276): nothing per project to filter.",
  "PUT /api/spend-caps": "Global spend caps: owner only (`change_spend_caps`, enforced).",
  "GET /api/spend-caps/changes": "Global spend caps' change log: owner only (enforced).",
  "POST /api/spend-caps/changes/:changeId/revert":
    "Reverts a global spend caps change: owner only (enforced); global, no project.",
};

/**
 * MCP tools that may run without naming a project (an optional `project` or `ticket` given is
 * still checked). Any other tool called without one is refused.
 */
export const CROSS_PROJECT_TOOLS: Readonly<Record<string, string>> = {
  accept_config_change: "One change: owner only (`decide_config_change`, enforced).",
  accept_tolerance_limit:
    "Tolerance limits review (AI-1250): the readable projects, change_project_settings on each, checked before any write.",
  act_on_group:
    "Do all (AI-925): with `project` checked; without, every project's group, owner only per project and per row (`requireCan`, enforced).",
  answer_question: "One question: owner only (`answer_question`, enforced).",
  baseline_status:
    "Without `project`, the platform files rollouts (AI-1057) over every managed project: readable projects only (canRead, enforced before any read).",
  clear_quota_idle: "Subscription quota: owner only.",
  create_project: "Creates a project: owner only (`register_project`, enforced); no project yet.",
  dashboard:
    "Without `project`, every project's figures: readable projects only (canRead, enforced).",
  tolerance_review:
    "Tolerance limits review (AI-1250) over every project's weekly outcomes: readable projects only (canRead, enforced).",
  get_quota: "Subscription quota: owner only.",
  get_routing: "Without `project`, the global routing: nothing to filter.",
  list_config_changes:
    "Without `project`, every project's changes: not filtered yet. With `id` (AI-897): its project readable (canRead, enforced), else the same error as unknown.",
  list_installed_repos:
    "Add project's repo picker (AI-562): owner only (`register_project`, enforced); no project yet.",
  list_needs_me:
    "Every project's inbox. Not filtered yet: tickets, questions, epic breakdowns, waiting merges and dependency alerts. Readable projects only (canRead, enforced): blockers, review alerts, config changes, epics to break down and section proposals.",
  list_projects: "Every project. Not filtered yet.",
  improve_runs:
    "Without `project`, every project's Improve runs (AI-1119): readable projects only (canRead, enforced before any run is read).",
  list_routing_changes:
    "Global routing's change log (AI-275): owner only (`change_routing`, enforced).",
  list_work: "Without `project`, every project's open tickets. Not filtered yet.",
  now: "Without `project`, the Now strip over every project's board (AI-545). Not filtered yet.",
  reject_config_change: "One change: owner only (`decide_config_change`, enforced).",
  set_up_next:
    "Names its projects through `ticket` or `tickets` (AI-999), both checked; with neither it refuses before any read.",
  set_config_change_scope:
    "One change (AI-567): owner only (`change_project_settings`, enforced); a platform route files into project AI as the owner.",
  revert_routing_change:
    "Reverts a global or project routing change (AI-275): the change's project is checked with canRead.",
  get_model_catalog: "The model catalog (AI-477): global, nothing per project to filter.",
  confirm_model_price: "Corrects a catalog price: owner only (`change_routing`, enforced).",
  list_spend_cap_changes: "Global spend caps' change log: owner only (enforced).",
  revert_spend_cap_change: "Reverts a global spend caps change: owner only (enforced); no project.",
  roadmap:
    "Without `project`, every project's roadmap: readable projects only (canRead, enforced).",
  set_setting:
    "Without `project`, a global setting (AI-780): global spend caps (`change_spend_caps`), routing (`change_routing`) and the daily digest (`change_email_settings`), each owner only, enforced by its service; a project setting is refused without one.",
  status:
    "Without `ticket`, every project's counts. Not filtered yet: ticket counts, merge holds, and the Needs-you parts `list_needs_me` doesn't filter.",
  system_reviews:
    "Without `project`, every project's review state (AI-584): readable projects only (canRead, enforced).",
  task_evals: "Task eval runs (AI-700), platform-wide: owner only (`start_task_evals`, enforced).",
  start_task_evals:
    "Starts a task eval run (AI-700): owner only (`start_task_evals`, enforced); the cases name their projects.",
  test_email: "Needs-you email test send: owner only (`send_test_email`, enforced).",
  send_digest_now:
    "Daily digest send now, every project's waiting items to the owner (AI-558): owner only (`send_test_email`, enforced).",
};

/** What a refused lookup names, and the body an unknown one gets. */
export interface ProjectTarget {
  projectId: string;
  /** The not-found error an unknown one gets, e.g. "project not found". */
  error: string;
}

/**
 * The project an `/api` path names: `/api/projects/{projectId}[/…]` or `/api/tickets/{KEY}[/…]`
 * (the key's prefix is the project). Null for every other path.
 */
export function projectOfPath(path: string): ProjectTarget | null {
  const project = /^\/api\/projects\/([^/]+)(?:\/|$)/.exec(path);
  if (project?.[1]) return { projectId: decode(project[1]), error: "project not found" };
  const ticket = /^\/api\/tickets\/([^/]+)(?:\/|$)/.exec(path);
  if (ticket?.[1]) return ticketTarget(decode(ticket[1]));
  return null;
}

/**
 * Input fields (MCP tool input, API request body) that hold ticket keys, one or a list.
 * `registries.test.ts` fails when a tool takes a ticket key in any other field.
 */
export const TICKET_KEY_FIELDS = [
  "ticket",
  "parent",
  "parentId",
  "sourceTicketId",
  "blockedBy",
  "tickets",
  "above",
  "below",
  "epic",
];

/**
 * The projects an input (MCP tool input or API request body) names: its `project`, and the
 * prefix of every ticket key in a `TICKET_KEY_FIELDS` field. A value that isn't a key (a ticket
 * id, which only ever resolves in the path's own project, or null) names nothing.
 */
export function projectsOfInput(input: unknown): ProjectTarget[] {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return [];
  const fields = input as Record<string, unknown>;
  const targets: ProjectTarget[] = [];
  if (typeof fields.project === "string") {
    const project = fields.project;
    targets.push({ projectId: projectIdFor(project), error: `project ${project} not found` });
  }
  for (const field of TICKET_KEY_FIELDS) {
    const value = fields[field];
    for (const key of Array.isArray(value) ? value : [value]) {
      const target = typeof key === "string" ? ticketTarget(key) : null;
      if (target) targets.push(target);
    }
  }
  return targets;
}

/** Query parameters that name a project (`/api/work?project=`, `/api/routing?projectId=`). */
export const PROJECT_QUERY_PARAMS = ["project", "projectId"];

/** The projects an `/api` query names: every value of a `PROJECT_QUERY_PARAMS` parameter. */
export function projectsOfQuery(query: Record<string, string[] | undefined>): ProjectTarget[] {
  return PROJECT_QUERY_PARAMS.flatMap((param) =>
    (query[param] ?? []).map((value) => ({
      projectId: projectIdFor(value),
      error: "project not found",
    })),
  );
}

/**
 * The `/api` check, after sign-in and the body cap. It checks the project a route's path names
 * and every project its query or JSON body names; a refusal is that thing's unknown-one 404. A route with
 * no project in its path passes only when listed in `CROSS_PROJECT_ROUTES`; any other is refused
 * with 404 (fail closed). A path no route matches falls through to the router's 404.
 */
export function requireProjectAccess(access: ProjectAccess): MiddlewareHandler<AuthEnv> {
  return async (c, next) => {
    const route = matchedRoute(c.req.method, matchedRoutes(c));
    const actor = actorOf(c.get("identity"));
    // A malformed ticket key names no project; its route still answers it (404) as before.
    const pathTarget = projectOfPath(c.req.path);
    if (!route && !pathTarget) return next();
    if (route && !isProjectRoute(route) && !(route in CROSS_PROJECT_ROUTES)) {
      log("ERROR", "route has no project scope", { actor, route });
      return c.json({ error: "not found" }, 404);
    }
    const targets = [
      ...(pathTarget ? [pathTarget] : []),
      ...projectsOfQuery(c.req.queries()),
      ...projectsOfInput(await jsonBody(c)),
    ];
    const refused = await refusedTarget(access, actor, targets, "api");
    return refused ? c.json({ error: refused.error }, 404) : next();
  };
}

/** The first project in `targets` the caller can't read, logged; null when all are readable. */
export async function refusedTarget(
  access: ProjectAccess,
  actor: EventActor,
  targets: ProjectTarget[],
  via: "api" | "mcp" = "mcp",
): Promise<ProjectTarget | null> {
  for (const target of targets) {
    if (!(await access.canRead(actor, target.projectId))) {
      log("WARNING", "project access refused", { via, actor, projectId: target.projectId });
      return target;
    }
  }
  return null;
}

/** True for a route pattern under `/api/projects/:projectId` or `/api/tickets/:key`. */
export function isProjectRoute(route: string): boolean {
  return /^[A-Z]+ \/api\/(projects\/:projectId|tickets\/:key)(\/|$)/.test(route);
}

/**
 * The handler route a request matched, as `METHOD /pattern`; null when only middleware did. Hono
 * answers HEAD with the GET handler, so HEAD matches as GET.
 */
function matchedRoute(method: string, routes: { method: string; path: string }[]): string | null {
  const as = method === "HEAD" ? "GET" : method;
  const handler = routes.findLast((r) => r.method === as && !r.path.endsWith("*"));
  return handler ? `${handler.method} ${handler.path}` : null;
}

/**
 * A write's body parsed as JSON whatever its content type, so no header can hide keys from the
 * check; null when there is none or it isn't JSON. Hono caches it for the route's own parsing.
 */
async function jsonBody(c: Context): Promise<unknown> {
  if (c.req.method === "GET" || c.req.method === "HEAD") return null;
  return c.req.json().catch(() => null);
}

function ticketTarget(key: string): ProjectTarget | null {
  if (!TicketKey.safeParse(key).success) return null;
  return {
    projectId: projectIdFor(key.slice(0, key.lastIndexOf("-"))),
    error: notFound("ticket", key).message,
  };
}

function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** A structured log line; refusals carry the actor (`user:<uid>`), never the email (ADR-0015). */
function log(severity: "WARNING" | "ERROR", message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity, message, component: "project-access", ...fields }));
}
