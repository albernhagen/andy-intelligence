import { OpenAPIHono, createRoute, z } from "@hono/zod-openapi";
import {
  CHAT_LIMITS,
  type BaselineConfigStore,
  type AgentTokenSource,
  type AgentTokenSyncLedger,
  type AlertTicketLedger,
  WorkTrackerError,
  type ChatModel,
  type CodeEventLog,
  type ConfigChangeStore,
  type ReviewFindingLog,
  type MergeQueueStore,
  type FileLeaseStore,
  type CodeHostConnectionStore,
  type OAuthGrantStore,
  type RunStore,
  type WatchdogQueue,
  type WorkTracker,
  type QuotaStore,
  type DeploymentStore,
  type HealthProbe,
  type ReleaseRequestStore,
  type ReviewDispatchLedger,
  type MilestoneStore,
  type EpicBreakdownStore,
  type SystemReviewStore,
  type SystemReviewSummaryStore,
  type TaskEvalStore,
  type ChangeRecordStore,
  type ImproveRunStore,
  type DigestSummaryStore,
  type StallStore,
  type RoutingConfigStore,
  type ProjectVersions,
  type LiveSignals,
  type SpendLedger,
  type ReleaseNoteStore,
  type ProjectLogoStore,
  type SpendCapsStore,
  type ModelCatalogStore,
  type TicketCostStore,
  type DashboardDayStore,
  type CodeHostCallDayStore,
  type StageMoveStore,
  type TicketSnapshotStore,
  type PrOutcomeStore,
  type SpendNoticeLedger,
  type DependencyBumpLedger,
  type CatchUpLedger,
  type ItemChatStore,
  type AutopilotLog,
  type IdeaReviewStore,
} from "@andy/contracts";
import type { CreatedApp } from "@andy/github";
import {
  ALL_PROJECTS,
  DomainError,
  LiveSignalReaderLog,
  bumpLogged,
  type EmailNotificationsDeps,
} from "@andy/domain";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { MiddlewareHandler } from "hono";
import * as apiRoutes from "./api-routes";
import type { PushDeps } from "./push";
import { requireAllowedUser, type AuthEnv, type TokenVerifier } from "./auth";
import type { CodeHostFactory } from "./github/connection";
import type { AlertTokenVerifier } from "./alert-tickets";
import type { ActionsTokenVerifier } from "./github/token";
import type { ClientMetadataResolver } from "./mcp";
import { requireProjectAccess, type ProjectAccess } from "./project-access";
import { readMeterMiddleware } from "./read-meter";
// Callers outside the package (web tests, e2e, gen:api) pass today's rule explicitly.
export { ownerOnlyAccess } from "./project-access";
import * as publicRoutes from "./public-routes";
import { securityHeaders } from "./security-headers";
import { createServices, type RouteModule } from "./services";
import type { ProviderModelLister } from "./model-refresh";
import type { InvokerTokenVerifier } from "./watchdog";
import { gitHubRateLimit } from "./github/rate-limit";

/** Request body cap for /api/* (ADR-0028: everything that can grow gets a cap). */
export const MAX_BODY_BYTES = 256 * 1024;
/** The longest any request but a chat turn may take (ADR-0028); Cloud Run allows 240 s (AI-421). */
export const REQUEST_TIMEOUT_MS = 60_000;
/** Methods that change nothing: no all-projects bump after them (AI-707). */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
/** A request that runs a whole chat turn before it answers (MCP `refine_chat`): the turn and a margin. */
export const CHAT_REQUEST_TIMEOUT_MS = CHAT_LIMITS.timeoutMs + 20_000;

export interface WebConfig {
  firebaseApiKey: string;
  firebaseAuthDomain: string;
  projectId: string;
}

export interface AppDeps {
  verifier: TokenVerifier;
  allowedEmails: ReadonlySet<string>;
  version: string;
  /**
   * AI-729: the platform commit this image was built from (`PLATFORM_SHA`, set by the deploy).
   * Agent tasks read their procedure and result schema there. Unset: the executor's own commit.
   */
  platformSha?: string | null | undefined;
  /** Public Firebase web config (not secret) served to the SPA. */
  webConfig: WebConfig;
  tracker: WorkTracker;
  /**
   * AI-710: every Firestore read is already counted at the SDK (`countFirestoreReads`, set up by
   * `main.ts`), so the stores aren't wrapped by the read meter as well (that would count twice).
   * Unset (tests, in-memory stores): the listed store reads are counted (`METERED_READS`).
   */
  readsCountedAtSource?: boolean | undefined;
  /** Agent run records (M1.6a: Claude Code executor). */
  runs: RunStore;
  /**
   * Config changes: pending ones from review findings (ADR-0097; routes absent when unset) and
   * the log every project-settings write appends to (M4.11; off when unset).
   */
  configChanges?: ConfigChangeStore | undefined;
  /**
   * The merge queue per repo (AI-110, ADR-0150). Unset (local dev, tests): an in-memory store,
   * which serialises merges within one process only.
   */
  mergeQueues?: MergeQueueStore | undefined;
  /**
   * File leases per project (AI-847, ADR-0307). Unset (local dev, tests): an in-memory store,
   * which keeps leases atomic within one process only.
   */
  fileLeases?: FileLeaseStore | undefined;
  /** Stored review findings (ADR-0097 PR B); until then none, so sweeps propose nothing. */
  reviewFindings?: ReviewFindingLog | undefined;
  /**
   * Release notes (AI-159): merged PRs store one (webhook) and What's new reads them. Off (no
   * route, no MCP tool) when unset.
   */
  releaseNotes?: ReleaseNoteStore | undefined;
  /**
   * Milestones (ADR-0131). Dispatch (AI-306) and the roadmap (AI-305) read them;
   * unset, a ticket with a milestone is held and one without runs as before, and the roadmap lists
   * every epic under No milestone. Absent: no milestone routes or tools (AI-304).
   */
  milestones?: MilestoneStore | undefined;
  /**
   * Epic breakdowns (AI-383, ADR-0155). Needs `milestones` too; absent, no breakdown routes or
   * tools and plan-epic tasks can't start.
   */
  epicBreakdowns?: EpicBreakdownStore | undefined;
  /**
   * System review record (AI-583, ADR-0218): every review run per project. Absent: merged
   * security reviews aren't recorded there.
   */
  systemReviews?: SystemReviewStore | undefined;
  /**
   * Weekly "state of the system" summaries (AI-593, ADR-0230). Needs `systemReviews` and chat;
   * absent, none are written or shown.
   */
  systemReviewSummaries?: SystemReviewSummaryStore | undefined;
  /**
   * Task eval runs (AI-700, ADR-0245). Absent: no task eval routes or tools, and none can start.
   */
  taskEvals?: TaskEvalStore | undefined;
  /** PR reviews started from the default branch (AI-1433, ADR-0715). Absent: none start. */
  reviewDispatches?: ReviewDispatchLedger | undefined;
  /** Change records (AI-941, ADR-0507). Absent: merges record none and no verdict pass runs. */
  changeRecords?: ChangeRecordStore | undefined;
  /** Improve runs (AI-1117, ADR-0513): absent, no weekly Improve task starts. */
  improveRuns?: ImproveRunStore | undefined;
  /**
   * Digest summaries (AI-323, ADR-0137): one per project per day. Needs `releaseNotes` too;
   * absent, the digest has no summary and the retry route answers 503.
   */
  digestSummaries?: DigestSummaryStore | undefined;
  /** Stalled tickets and PRs (AI-987), kept by the hourly stall check; absent: no check runs. */
  stalls?: StallStore | undefined;
  /** Subscription quota readings (M1.9). Without it every window reads unknown. */
  quota?: QuotaStore | undefined;
  /**
   * Deployment records (AI-161): written by deploy workflows' reports (AI-180, routes absent when
   * unset) and read by the DORA panel (AI-200, empty when unset).
   */
  deployments?: DeploymentStore | undefined;
  /** The deploy's health check (ADR-0270); unset (tests, local dev): none is made. */
  healthProbe?: HealthProbe | undefined;
  /** Promote and rollback requests (AI-199: M6.12); routes and tools absent when unset. */
  releaseRequests?: ReleaseRequestStore | undefined;
  /** Model routing (AI-230, AI-238); without it every run takes `DEFAULT_ROUTING`. */
  routing?: RoutingConfigStore | undefined;
  /**
   * Paid spend: the gate reserves pay_per_use agent tasks (AI-248) and the caps settings read its
   * totals (AI-249). Without it every pay_per_use task is refused and spend reads unknown.
   */
  spendLedger?: SpendLedger | undefined;
  /**
   * Chat turns with Claude (AI-423, ADR-0171), behind the spend gate. Absent: chat is off. The
   * Claude API adapter reads its key per turn, so a missing key also reads as off.
   */
  chatModel?: ChatModel | undefined;
  /** The global spend caps (AI-276); without it the code defaults, read-only. */
  spendCapsStore?: SpendCapsStore | undefined;
  /** The model catalog (AI-477); without it the code's catalog, read-only. */
  modelCatalogStore?: ModelCatalogStore | undefined;
  /** Providers whose model lists the weekly refresh reads (AI-477); absent: no refresh. */
  modelProviders?: ProviderModelLister[] | undefined;
  /**
   * Stored cost totals per ticket (AI-455, ADR-0183), read by roll-ups. Absent: kept in memory,
   * rebuilt from the agent tasks on each instance's first read.
   */
  ticketCosts?: TicketCostStore | undefined;
  /**
   * Stored agent-task figures per project and day (AI-624, ADR-0227), read by the dashboards.
   * Absent: kept in memory, rebuilt from the agent tasks on each instance's first read.
   */
  dashboardDays?: DashboardDayStore | undefined;
  /**
   * GitHub calls per project and day (AI-1060), added by the call meter, read by Insights.
   * Absent: none are read (the meter keeps none either).
   */
  codeHostCallDays?: CodeHostCallDayStore | undefined;
  /**
   * Each changed ticket's stage moves (AI-625, ADR-0228), read by the dashboards. Absent: kept
   * in memory per instance.
   */
  stageMoves?: StageMoveStore | undefined;
  /**
   * Each project's ticket snapshot, stored (AI-903, ADR-0302): a new instance loads it instead of
   * reading every ticket. Absent: each instance reads every ticket on its first call.
   */
  ticketSnapshots?: TicketSnapshotStore | undefined;
  /** Each PR's failed checks and merge (AI-626, ADR-0229). Absent: not recorded. */
  prOutcomes?: PrOutcomeStore | undefined;
  /** Project logos (AI-393); absent: no logo routes or tools, every project shows its default mark. */
  projectLogos?: ProjectLogoStore | undefined;
  /**
   * What the spend notices have sent (AI-257: M10.9): their dedupe and daily cap. Absent: the
   * gate sends no spend notices.
   */
  spendNotices?: SpendNoticeLedger | undefined;
  /**
   * Security bumps started per project (AI-518): their dedupe and daily cap. Absent: no bump
   * starts, on its own or by hand, and alert groups carry none.
   */
  dependencyBumps?: DependencyBumpLedger | undefined;
  /**
   * Platform catch-up tickets opened per project (AI-522): their dedupe and daily cap. Absent: no
   * catch-up opens, on its own or by hand, and the Baseline page lists none.
   */
  catchUps?: CatchUpLedger | undefined;
  /** What Autopilot did per project (AI-717, ADR-0247). Unset (tests, local dev): in memory. */
  autopilotLog?: AutopilotLog | undefined;
  /** Each project's latest ideas review (AI-1292, ADR-0618). Unset (tests, local dev): in memory. */
  ideaReviews?: IdeaReviewStore | undefined;
  /** Chat with Andy Intelligence's conversations (AI-645, ADR-0234). Unset (tests, local dev): in memory. */
  itemChats?: ItemChatStore | undefined;
  /** Per-project baseline config (AI-582, ADR-0217). Unset (tests, local dev): in memory. */
  baselineConfigs?: BaselineConfigStore | undefined;
  /**
   * Per-project change counters (AI-222): with them, every tracker and run write bumps its
   * project, and the board and ticket list serve unchanged polls from a cache. Without, no cache.
   */
  projectVersions?: ProjectVersions | undefined;
  /**
   * Live signals (AI-841, ADR-0363): with them, each allow-listed user's first request to this
   * instance records them as a signal reader. `main.ts` also publishes on every project bump.
   */
  liveSignals?: LiveSignals | undefined;
  /**
   * Who may read which project (AI-252: M8.3), for `/api` and MCP alike. Required, with no
   * default, so a wiring omission can't turn the check off: `main.ts` passes `ownerOnlyAccess()`.
   */
  projectAccess: ProjectAccess;
  /**
   * The only host served (ADR-0044), e.g. `ai.andybernhagen.com`. Requests for any other host
   * (the default run.app URLs) get 404, except /health for monitoring. Unset: every host (local dev).
   */
  publicHost?: string | undefined;
  /**
   * Run watchdog (M1.6b, §7.1): each dispatched run queues a check at its deadline, delivered
   * to `/runs/{id}/watchdog` with the invoker's OIDC token. Off (no checks, route absent) when
   * not configured, e.g. local dev.
   */
  watchdog?:
    | {
        queue: WatchdogQueue;
        /** The OIDC audience: `PUBLIC_URL`. */
        publicUrl: string;
        /** The invoker service account the queue's tokens must be for. */
        invokerEmail: string;
        /** Test seam; defaults to Google's ID token verification. */
        verifyInvokerToken?: InvokerTokenVerifier;
      }
    | undefined;
  /**
   * Weekly model refresh (AI-477, ADR-0273): Cloud Scheduler calls `/jobs/model-refresh` with its
   * service account's OIDC token. Off (route absent) when not configured, e.g. local dev.
   */
  modelRefresh?:
    | {
        /** The OIDC audience: `PUBLIC_URL`. */
        publicUrl: string;
        /** The scheduler's service account the tokens must be for. */
        invokerEmail: string;
        /** Test seam; defaults to Google's ID token verification. */
        verifyInvokerToken?: InvokerTokenVerifier;
      }
    | undefined;
  /**
   * Agent token sync (AI-565, ADR-0212): Cloud Scheduler calls `/jobs/agent-token-sync` with its
   * service account's OIDC token; the job writes the stored Claude token to managed repos. Off
   * (route absent, setup steps show the `token` command) when not configured, e.g. local dev.
   */
  agentTokenSync?:
    | {
        source: AgentTokenSource;
        ledger: AgentTokenSyncLedger;
        /** The OIDC audience: `PUBLIC_URL`. */
        publicUrl: string;
        /** The scheduler's service account the tokens must be for. */
        invokerEmail: string;
        /** Test seam; defaults to Google's ID token verification. */
        verifyInvokerToken?: InvokerTokenVerifier;
      }
    | undefined;
  /**
   * Hosting cost (AI-1351): the billing budget topic's push subscription calls
   * `/jobs/budget-notification` with its service account's OIDC token. Off (route absent, hosting
   * shows "not reported yet") when not configured, e.g. local dev.
   */
  budgetNotification?:
    | {
        /** The OIDC audience: `PUBLIC_URL`. */
        publicUrl: string;
        /** The push subscription's service account the tokens must be for. */
        invokerEmail: string;
        /** Test seam; defaults to Google's ID token verification. */
        verifyInvokerToken?: InvokerTokenVerifier;
      }
    | undefined;
  /**
   * Production alerts to tickets (AI-1347, ADR-0657): a managed project's alert push posts each
   * incident to `/alerts/incidents` with a Google ID token whose email is that project's alert
   * identity. Off (route absent) when not configured, e.g. local dev.
   */
  alertTickets?:
    | {
        ledger: AlertTicketLedger;
        /** The OIDC audience is `PUBLIC_URL` plus the route's path. */
        publicUrl: string;
        /** Test seam; defaults to Google's ID token verification. */
        verifyAlertToken?: AlertTokenVerifier;
      }
    | undefined;
  /** MCP endpoint + its OAuth server; off (routes absent) when not configured. */
  mcp?:
    | {
        publicUrl: string;
        grants: OAuthGrantStore;
        clients: ClientMetadataResolver;
        now?: () => Date;
      }
    | undefined;
  /**
   * Needs-you email (AI-77): when set, a ticket that starts to need Andy is emailed, batched and
   * capped. Absent: email is off and the settings page says so.
   */
  email?: Omit<EmailNotificationsDeps, "tracker"> | undefined;
  /** AI-479: `RESEND_API_KEY` is set but malformed, so email is off; the settings page says so. */
  emailKeyInvalid?: boolean | undefined;
  /** Phone notifications (AI-792): absent until the VAPID keys are set; Settings says so. */
  push?: PushDeps | undefined;
  /**
   * GitHub App (ADR-0041, ADR-0043): setup from the UI, webhook receiver, repo checks at
   * registration, repo tokens for CI. Off (routes absent) when not configured, e.g. local dev.
   */
  github?:
    | {
        /** This service's public origin: manifest URLs and the Actions OIDC audience. */
        publicUrl: string;
        connections: CodeHostConnectionStore;
        events: CodeEventLog;
        /** Test seams; default to the real GitHub calls. */
        codeHostFor?: CodeHostFactory;
        exchangeCode?: (code: string) => Promise<CreatedApp>;
        verifyActionsToken?: ActionsTokenVerifier;
        verifyBaselineDeviationsToken?: ActionsTokenVerifier;
        verifySystemReviewModelToken?: ActionsTokenVerifier;
        now?: () => Date;
      }
    | undefined;
}

const Health = z.object({ status: z.literal("ok"), version: z.string() }).openapi("Health");
const Me = z.object({ email: z.string(), uid: z.string() }).openapi("Me");
const ErrorBody = z.object({ error: z.string() }).openapi("Error");

const healthRoute = createRoute({
  method: "get",
  path: "/health",
  responses: {
    200: { content: { "application/json": { schema: Health } }, description: "Service is up" },
  },
});

const meRoute = createRoute({
  method: "get",
  path: "/api/me",
  security: [{ bearer: [] }],
  responses: {
    200: { content: { "application/json": { schema: Me } }, description: "Signed-in user" },
    401: { content: { "application/json": { schema: ErrorBody } }, description: "No token" },
    403: { content: { "application/json": { schema: ErrorBody } }, description: "Not allowed" },
  },
});

const DOMAIN_STATUS = {
  invalid_transition: 422,
  dor_not_met: 422,
  forbidden: 403,
  invalid_repo: 422,
  repo_taken: 409,
  invalid_step: 422,
  not_refinable: 422,
  not_buildable: 422,
  run_limit: 409,
  spend_cap: 409,
  quota_reserve: 409,
  paused: 409,
  no_route: 422,
  run_finished: 409,
  executor_unavailable: 503,
  dispatch_failed: 502,
  cancel_failed: 502,
  plan_not_decidable: 409,
  not_promotable: 409,
  invalid_reference: 422,
  invalid_field: 422,
  not_clearable: 409,
  not_acceptable: 409,
  brief_too_long: 422,
  brief_pr_open: 409,
  section_too_long: 422,
  not_editable: 422,
  code_host_unavailable: 503,
  rate_limited: 429,
  not_revertible: 409,
  not_releasable: 409,
  reservation_limit: 409,
} as const;

export function createApp(input: AppDeps) {
  // The type requires it; this stops a caller that slips past the type (fail closed).
  if (!input.projectAccess) throw new Error("createApp needs a projectAccess rule");
  const services = createServices(input);
  const deps = services.deps;
  const app = new OpenAPIHono<AuthEnv>({
    // Validation failures: 400 with the field paths, not Zod's raw error object.
    defaultHook: (result, c) => {
      if (!result.success) {
        const details = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
        return c.json({ error: "invalid request", details }, 400);
      }
      return undefined;
    },
  });

  app.onError((caught, c) => {
    // GitHub's API limit (AI-571) reads as what it is, with its reset time.
    const err = gitHubRateLimit(caught) ?? caught;
    if (err instanceof WorkTrackerError) {
      return c.json({ error: err.message }, err.code === "not_found" ? 404 : 409);
    }
    if (err instanceof DomainError) {
      return c.json({ error: err.message, details: err.details }, DOMAIN_STATUS[err.code]);
    }
    if (err instanceof HTTPException && err.status === 504) {
      return c.json({ error: "the request took too long" }, 504);
    }
    console.error(
      JSON.stringify({
        severity: "ERROR",
        message: err.message,
        stack: err.stack,
        path: c.req.path,
        method: c.req.method,
      }),
    );
    return c.json({ error: "internal error" }, 500);
  });

  // ADR-0028, AI-421: Cloud Run's request timeout is 240 s so a chat turn can finish; every
  // request still ends at 60 s here (504) unless its handler extends the deadline, which only
  // an MCP chat tool with a message does, after auth and the body limit. A streamed turn answers
  // at once, so it needs no extension; the turn's own 180 s deadline ends its stream. The
  // response ends at the deadline; a handler still running is not cancelled.
  app.use("*", async (c, next) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      const arm = (ms: number) => {
        clearTimeout(timer);
        timer = setTimeout(() => reject(new HTTPException(504)), ms);
      };
      c.set("extendDeadline", () => arm(CHAT_REQUEST_TIMEOUT_MS));
      arm(REQUEST_TIMEOUT_MS);
    });
    try {
      await Promise.race([next(), late]);
    } finally {
      clearTimeout(timer);
    }
  });

  // AI-315: one log line per request with the documents it read (`read-meter.ts`).
  app.use("*", readMeterMiddleware());

  // CSP, HSTS, nosniff and friends on every response (AI-492). No page of ours may be framed:
  // the OAuth consent page must not be clickjacked.
  app.use("*", securityHeaders(deps.webConfig.firebaseAuthDomain));

  const publicHost = deps.publicHost?.toLowerCase();
  if (publicHost) {
    app.use("*", async (c, next) => {
      if (c.req.path === "/health" || new URL(c.req.url).host === publicHost) return next();
      return c.json({ error: "not found" }, 404);
    });
  }

  app.openapi(healthRoute, (c) => c.json({ status: "ok" as const, version: deps.version }, 200));

  app.get("/config.json", (c) => c.json(deps.webConfig));

  // Public, outside /api: each checks its own caller (AI-145: listed in public-routes.ts).
  register(app, services, publicRoutes);

  // Middleware runs in registration order: everything registered below is behind it on /api/*.
  app.use("/api/*", requireAllowedUser(deps.verifier, deps.allowedEmails));
  if (deps.liveSignals)
    app.use("/api/*", recordSignalReaders(deps.liveSignals, deps.allowedEmails));
  app.use(
    "/api/*",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "request body too large" }, 413),
    }),
  );
  app.use("/api/*", requireProjectAccess(deps.projectAccess));
  // AI-707: a web write that succeeded moves the all-projects counter before it answers, so the
  // inbox's next poll, on either instance, reads fresh. It covers writes no ticket store sees
  // (a review finding's decision, a merge, a setting).
  const versions = deps.projectVersions;
  if (versions) {
    app.use("/api/*", async (c, next) => {
      await next();
      if (READ_METHODS.has(c.req.method) || c.res.status >= 400) return;
      await bumpLogged(versions, ALL_PROJECTS, "web write");
    });
  }

  app.openapi(meRoute, (c) => {
    const { email, uid } = c.get("identity");
    return c.json({ email, uid }, 200);
  });

  register(app, services, apiRoutes);

  app.openAPIRegistry.registerComponent("securitySchemes", "bearer", {
    type: "http",
    scheme: "bearer",
    bearerFormat: "JWT",
  });
  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: { title: "andy-intelligence", version: deps.version },
  });

  return app;
}

/**
 * Records each allow-listed user as a live signal reader on their first request to this instance
 * (AI-841, ADR-0363). Runs after sign-in, so only allow-listed users get here.
 */
function recordSignalReaders(
  signals: LiveSignals,
  allowedEmails: ReadonlySet<string>,
): MiddlewareHandler<AuthEnv> {
  const readers = new LiveSignalReaderLog(signals, (email) =>
    allowedEmails.has(email.toLowerCase()),
  );
  return async (c, next) => {
    const { uid, email } = c.get("identity");
    await readers.record(uid, email);
    await next();
  };
}

/** Registers each listed module's routes (a module namespace: its exports in name order). */
function register(
  app: OpenAPIHono<AuthEnv>,
  services: ReturnType<typeof createServices>,
  modules: Record<string, RouteModule>,
): void {
  for (const routes of Object.values(modules)) routes(app, services);
}
