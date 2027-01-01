import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  Run,
  RunUsage,
  RunPackagesRequest,
  type RunPackagesResponse,
  RunReportRequest,
  type QuotaDelta,
  type QuotaReading,
  type QuotaStore,
  type RunExecutor,
} from "@andy/contracts";
import {
  STARTABLE_STEPS,
  parseRateLimits,
  quotaDelta,
  quotaRejection,
  type ParsedRateLimits,
  type RunService,
} from "@andy/domain";
import { bodyLimit } from "hono/body-limit";
import { actorOf, type AuthEnv } from "./auth";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import type { ActionsTokenVerifier } from "./github/token";
import type { RouteModule } from "./services";

/**
 * Agent runs (M1.6a: Claude Code executor). Andy starts and lists runs under /api. The run
 * itself calls back outside /api (§9 agent callback auth): it presents its Actions OIDC token,
 * and the claims must match the repo, platform workflow and workflow run it was dispatched as.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const ok = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const TicketParams = z.object({
  projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/),
  ticketId: z.uuid(),
});
const StartRun = z.object({ step: z.enum(STARTABLE_STEPS) });
const QueuedStartBody = z
  .object({
    queued: z.object({ step: z.enum(STARTABLE_STEPS), at: z.string(), message: z.string() }),
  })
  .openapi("QueuedStart");
const RunParams = z.object({
  projectId: TicketParams.shape.projectId,
  runId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
});
const secured = { security: [{ bearer: [] }] };

const routes = {
  listRuns: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/tickets/{ticketId}/runs",
    request: { params: TicketParams },
    responses: { 200: ok(z.array(Run), "Runs, newest first"), 404: ok(ErrorBody, "Not found") },
  }),
  getRun: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/runs/{runId}",
    request: { params: RunParams },
    responses: { 200: ok(Run, "The agent task"), 404: ok(ErrorBody, "Not found") },
  }),
  startRun: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/runs",
    request: {
      params: TicketParams,
      body: { content: { "application/json": { schema: StartRun } }, required: true },
    },
    responses: {
      201: ok(Run, "Started"),
      202: ok(
        QueuedStartBody,
        "No agent task slot is free: queued, starts when one frees (AI-899)",
      ),
      400: ok(ErrorBody, "Invalid request"),
      404: ok(ErrorBody, "Not found"),
      409: ok(ErrorBody, "A run is already in flight"),
      422: ok(ErrorBody, "Rule violation"),
      502: ok(ErrorBody, "The platform refused the run"),
      503: ok(ErrorBody, "Nowhere to run it: GitHub isn't connected"),
    },
  }),
  // AI-952: "Have the platform fix it" on a ticket flagged for a platform failure.
  fixPlatform: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/platform-fix",
    request: { params: TicketParams },
    responses: {
      201: ok(z.object({ fix: z.string() }), "The platform fix ticket filed or reused"),
      403: ok(ErrorBody, "Not allowed"),
      404: ok(ErrorBody, "Not found"),
      409: ok(ErrorBody, "Not waiting on a platform failure"),
    },
  }),
  // AI-866: "Close the PR and build fresh" on a ticket whose PR's fix tasks ran out.
  freshBuild: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/fresh-build",
    request: { params: TicketParams },
    responses: {
      201: ok(Run, "The PR closed and the fresh build started"),
      202: ok(QueuedStartBody, "The PR closed; no agent task slot is free, so the build queued"),
      403: ok(ErrorBody, "Not allowed"),
      404: ok(ErrorBody, "Not found"),
      409: ok(ErrorBody, "Not waiting on used-up fix tasks, or its fresh build is spent"),
      422: ok(ErrorBody, "Rule violation"),
      503: ok(ErrorBody, "GitHub isn't connected"),
    },
  }),
  // AI-658, AI-1529: "Start an update from main" on a `sync_cap` or `sync_stopped` ticket.
  updateStart: createRoute({
    ...secured,
    method: "post",
    path: "/api/projects/{projectId}/tickets/{ticketId}/update-start",
    request: { params: TicketParams },
    responses: {
      201: ok(Run, "The update-from-main task started"),
      403: ok(ErrorBody, "Not allowed"),
      404: ok(ErrorBody, "Not found"),
      409: ok(
        ErrorBody,
        "Not waiting on an update from main, its daily cap is used up, or an agent task is running",
      ),
      422: ok(ErrorBody, "Rule violation"),
      503: ok(ErrorBody, "GitHub isn't connected"),
    },
  }),
};

export function registerRunRoutes(app: OpenAPIHono<AuthEnv>, runs: RunService): void {
  app.openapi(routes.listRuns, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await runs.list(projectId, ticketId), 200);
  });

  // The run detail screen (AI-101); the same read as MCP `get_run` (AI-293).
  app.openapi(routes.getRun, async (c) => {
    const { projectId, runId } = c.req.valid("param");
    return c.json(await runs.get(projectId, runId), 200);
  });

  app.openapi(routes.startRun, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const { step } = c.req.valid("json");
    // AI-899 (ADR-0298): at a full slot the start queues (202) instead of failing.
    const outcome = await runs.requestOrQueue(
      projectId,
      ticketId,
      step,
      actorOf(c.get("identity")),
    );
    if (outcome.queued) return c.json({ queued: outcome.queued }, 202);
    return c.json(outcome.run, 201);
  });

  app.openapi(routes.freshBuild, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    const outcome = await runs.requestFreshBuild(projectId, ticketId, actorOf(c.get("identity")));
    if (outcome.queued) return c.json({ queued: outcome.queued }, 202);
    return c.json(outcome.run, 201);
  });

  app.openapi(routes.updateStart, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(await runs.requestUpdate(projectId, ticketId, actorOf(c.get("identity"))), 201);
  });

  app.openapi(routes.fixPlatform, async (c) => {
    const { projectId, ticketId } = c.req.valid("param");
    return c.json(
      await runs.requestPlatformFix(projectId, ticketId, actorOf(c.get("identity"))),
      201,
    );
  });
}

// ── Callbacks from the run ───────────────────────────────────────────────────

export const RUN_CONTEXT_PATH = "/runs/:runId/context";
export const RUN_REPORT_PATH = "/runs/:runId/report";
export const RUN_PACKAGES_PATH = "/runs/:runId/packages";
/** A packages request holds the repo's whole lockfile (AI-1435); JSON escapes add a little. */
export const RUN_PACKAGES_MAX_BYTES = 6 * 1024 * 1024;
/** Verified callbacks per instance per minute (max 2 instances; ADR-0028). */
export const RUN_CALLBACK_RATE_LIMIT = 60;
/** Report body cap: a 20,000-character summary plus the step's capped structured output. */
export const RUN_REPORT_MAX_BYTES = 96 * 1024;
const RunId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

/** Who called back, for logs: the workflow run's id. */
const callerLabel = (caller: RunExecutor) => `actions:${caller.externalId}`;

function log(
  severity: "INFO" | "WARNING" | "ERROR",
  message: string,
  fields: Record<string, unknown> = {},
) {
  console.log(JSON.stringify({ severity, message, component: "run-callback", ...fields }));
}

export interface RunCallbackDeps {
  runs: RunService;
  verify: ActionsTokenVerifier;
  now?: (() => Date) | undefined;
  quota?: QuotaStore | undefined;
}

const NO_READINGS: ParsedRateLimits = { ok: true, readings: [] };

export function registerRunCallbacks(app: OpenAPIHono<AuthEnv>, deps: RunCallbackDeps): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(RUN_CALLBACK_RATE_LIMIT, 60_000, () => now().getTime());

  /** The verified caller (the cloud executor's Actions OIDC token), or null (401). */
  const authenticate = async (authorization: string | undefined): Promise<RunExecutor | null> => {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      const claims = await deps.verify(match[1]);
      if (!claims.job_workflow_ref || !claims.run_id) throw new Error("not an Actions job token");
      const executor: RunExecutor = {
        repo: claims.repository,
        ref: claims.job_workflow_ref,
        externalId: claims.run_id,
      };
      return executor;
    } catch {
      log("WARNING", "run callback token rejected");
      return null;
    }
  };

  /** Best effort: the run is already recorded, and a lost reading only leaves the gauge unknown. */
  const captureQuota = async (runId: string, parsed: ParsedRateLimits): Promise<void> => {
    if (!deps.quota) return;
    if (!parsed.ok) {
      log("WARNING", "quota reading discarded", { runId, issues: parsed.issues });
      return;
    }
    if (parsed.readings.length === 0) return;
    try {
      const stored = await deps.quota.latest("claude-sub");
      const believed = parsed.readings.filter((reading) => {
        const reason = quotaRejection(
          reading,
          stored.find((r) => r.window === reading.window),
          now(),
        );
        if (reason)
          log("WARNING", "quota reading rejected", { runId, window: reading.window, reason });
        return reason === null;
      });
      await deps.quota.save(believed);
    } catch (err) {
      log("ERROR", "quota reading not saved", { runId, error: String(err) });
    }
  };

  const parseUsage = (runId: string, raw: unknown): RunUsage | null => {
    if (raw === undefined || raw === null) return null;
    const parsed = RunUsage.safeParse(raw);
    if (parsed.success) return parsed.data;
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.code}`);
    log("WARNING", "run usage discarded", { runId, issues });
    return null;
  };

  /** Against the readings stored before this report's. Best effort, like captureQuota. */
  const measureQuota = async (
    runId: string,
    parsed: ParsedRateLimits,
  ): Promise<QuotaDelta | null> => {
    if (!deps.quota || !parsed.ok || parsed.readings.length === 0) return null;
    let before: QuotaReading[];
    try {
      before = await deps.quota.latest("claude-sub");
    } catch (err) {
      log("ERROR", "quota reading not read", { runId, error: String(err) });
      return null;
    }
    return quotaDelta(before, parsed.readings);
  };

  app.get(RUN_CONTEXT_PATH, async (c) => {
    const runId = RunId.safeParse(c.req.param("runId"));
    if (!runId.success) return c.json({ error: "not found" }, 404);
    const caller = await authenticate(c.req.header("authorization"));
    if (!caller) return c.json({ error: "unauthenticated" }, 401);
    // After verification, so unauthenticated floods can't use up the cap.
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    const context = await deps.runs.context(runId.data, caller);
    log("INFO", "run context served", { runId: runId.data, caller: callerLabel(caller) });
    return c.json(context, 200);
  });

  // AI-1435 (ADR-0706): sent before the build's report, so the report finds the PR on the run.
  app.post(
    RUN_PACKAGES_PATH,
    bodyLimit({
      maxSize: RUN_PACKAGES_MAX_BYTES,
      onError: (c) => c.json({ error: "request body too large" }, 413),
    }),
    async (c) => {
      const runId = RunId.safeParse(c.req.param("runId"));
      if (!runId.success) return c.json({ error: "not found" }, 404);
      const caller = await authenticate(c.req.header("authorization"));
      if (!caller) return c.json({ error: "unauthenticated" }, 401);
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      const body = RunPackagesRequest.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        const details = body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
        return c.json({ error: "invalid request", details: details.slice(0, 10) }, 400);
      }
      const opened = await deps.runs.requestPackages(runId.data, caller, body.data);
      return c.json({ opened } satisfies RunPackagesResponse, 200);
    },
  );

  app.post(
    RUN_REPORT_PATH,
    bodyLimit({
      maxSize: RUN_REPORT_MAX_BYTES,
      onError: (c) => c.json({ error: "request body too large" }, 413),
    }),
    async (c) => {
      const runId = RunId.safeParse(c.req.param("runId"));
      if (!runId.success) return c.json({ error: "not found" }, 404);
      const caller = await authenticate(c.req.header("authorization"));
      if (!caller) return c.json({ error: "unauthenticated" }, 401);
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      const body = RunReportRequest.safeParse(await c.req.json().catch(() => null));
      if (!body.success) {
        const details = body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
        return c.json({ error: "invalid request", details }, 400);
      }
      const { rateLimits, usage, ...report } = body.data;
      // Subscription quota readings come only from subscription runs (AI-260): an API-key run's
      // limits say nothing about the plan's windows.
      const subscription = (await deps.runs.billingOf(runId.data)) === "subscription";
      const limits = subscription ? parseRateLimits(rateLimits, now()) : NO_READINGS;
      const result = await deps.runs.report(runId.data, caller, {
        ...report,
        usage: parseUsage(runId.data, usage),
        quotaDelta: await measureQuota(runId.data, limits),
      });
      // A replayed report carries an old reading; it must not refresh takenAt.
      if (result === "recorded") await captureQuota(runId.data, limits);
      return c.json({ result }, 200);
    },
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => registerRunRoutes(app, s.runs);

/** Listed in `public-routes.ts` (AI-145): CI jobs present an Actions OIDC token. Needs the GitHub App. */
export const publicRoutes: RouteModule = (app, s) => {
  if (!s.verifyActionsToken) return;
  registerRunCallbacks(app, {
    runs: s.runs,
    verify: s.verifyActionsToken,
    now: s.now,
    quota: s.deps.quota,
  });
};
