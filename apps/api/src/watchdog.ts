import type { Hono } from "hono";
import type {
  AutopilotDrafts,
  ConfigProposals,
  AutopilotTasks,
  EpicBreakdownService,
  PlanChangeService,
  ReleaseService,
  RunService,
  VerifyingChecks,
  WeeklyReviewService,
  ImproveService,
  SystemReviewSummaryService,
  OpenPrPass,
  RepairPass,
  ToleranceGuard,
} from "@andy/domain";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import { z } from "@hono/zod-openapi";
import { SETTINGS_RETRY_ATTEMPTS_MAX } from "@andy/contracts";
import type { AuthEnv } from "./auth";
import type { BaselineDriftService } from "./github/baseline-drift";
import type { BaselineSettingsService } from "./github/baseline-settings";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import type { RouteModule } from "./services";
import { openPrPass } from "./open-pr-pass";
import { repairPass } from "./repair-pass";
import { toleranceGuard } from "./tolerance-guard";
import { weeklyEvalOf } from "./weekly-eval";
import { registerFollowUps, type FollowUpDeps } from "./watchdog-follow-ups";

/**
 * Run watchdog endpoint (M1.6b, ARCHITECTURE §7.1, §9). The watchdog queue calls it once per
 * run, at the run's deadline (and once per entry into Verifying, 2 hours later: AI-181), with a Google OIDC token for the invoker service account
 * (audience = PUBLIC_URL). Anything else is refused. A late or replayed call is a no-op: the
 * run's status changes are conditional on its current status.
 */

export const RUN_WATCHDOG_PATH = "/runs/:runId/watchdog";
/** Each minute until a dispatched run's agent job left GitHub's queue (AI-1495, ADR-0742). */
export const RUNNER_CHECK_PATH = "/runs/:runId/runner-check";
/** A ticket's 2-hour check, queued when it enters Verifying (AI-181, ADR-0114). */
export const VERIFYING_CHECK_PATH = "/projects/:projectId/tickets/:ticketId/verifying-check";
/** A release request's run check, queued after its dispatch (AI-199, ADR-0160). */
export const RELEASE_CHECK_PATH = "/projects/:projectId/release-requests/:requestId/check";
/** The weekly system reviews' pass, which queues the next one (AI-588, ADR-0221). */
export const WEEKLY_REVIEWS_PASS_PATH = "/system-reviews/weekly-pass";
/** An epic breakdown's Autopilot check at its grace end (AI-720, ADR-0268). */
export const AUTOPILOT_DRAFT_CHECK_PATH = "/projects/:projectId/epics/:epicId/autopilot-check";
/** An Autopilot pass an hour after an agent task couldn't be dispatched (AI-924, ADR-0312). */
export const AUTOPILOT_RETRY_CHECK_PATH = "/projects/:projectId/autopilot-retry";
/** A project's build-queue tick, queued after a user's change answered (AI-1082). */
export const DISPATCH_CHECK_PATH = "/projects/:projectId/dispatch";
/** Every project dispatched again just after GitHub's API limit resets (AI-917). */
export const GITHUB_LIMIT_PATH = "/github/limit-reset";
/** The hourly repair pass, which queues the next one and one repair per project (AI-1512). */
export const REPAIR_PASS_PATH = "/repairs/hourly-pass";
/** One project's hourly repair: its open PR pass, then its stall check (AI-1512). */
export const REPAIR_PROJECT_PATH = "/projects/:projectId/repair";
/** One project's open PR pass, queued after its repo's settings were applied (AI-995). */
export const OPEN_PR_PROJECT_PATH = "/projects/:projectId/open-pr-pass";
/** An approved epic breakdown's tickets, created after Andy's approval returned (AI-894, ADR-0300). */
export const BREAKDOWN_APPROVE_PATH = "/projects/:projectId/epics/:epicId/approve-finish";
/** An approved plan change's milestones, epics and first tickets, created after Andy's approval returned (AI-896, ADR-0300). */
export const PLAN_APPROVE_PATH = "/projects/:projectId/plan-change/approve-finish";
/** An accepted config change's PR, opened after Andy's accept returned (AI-897, ADR-0300). */
export const CONFIG_ACCEPT_PATH = "/projects/:projectId/config-changes/:changeId/accept-finish";
/** A project's platform settings applied again after GitHub's API limit resets (AI-966). */
export const SETTINGS_RETRY_PATH = "/projects/:projectId/settings-retry/:attempt";
/** A project's automatic platform files update tried once more after a passing cause (AI-1059). */
export const UPDATE_RETRY_PATH = "/projects/:projectId/update-retry";
/** The source repo's ruleset check after a PR merged, queued by the webhook (AI-1141). */
export const SOURCE_RULESET_PATH = "/github/source-ruleset/:number/:sha";
/** Verified watchdog calls per instance per minute (max 2 instances; ADR-0028). */
export const RUN_WATCHDOG_RATE_LIMIT = 30;

export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"];
const GOOGLE_JWKS = "https://www.googleapis.com/oauth2/v3/certs";

/** Resolves when the token is a valid Google ID token for the invoker; throws otherwise. */
export type InvokerTokenVerifier = (jwt: string) => Promise<void>;

/** Verifies signature (Google's JWKS, cached by jose), issuer, audience, expiry and SA email. */
export function invokerTokenVerifier(
  audience: string,
  invokerEmail: string,
  /** Test seam: a local key set instead of Google's. */
  jwks: JWTVerifyGetKey = createRemoteJWKSet(new URL(GOOGLE_JWKS)),
): InvokerTokenVerifier {
  return async (jwt) => {
    const { payload } = await jwtVerify(jwt, jwks, { issuer: GOOGLE_ISSUERS, audience });
    if (payload.email !== invokerEmail || payload.email_verified !== true) {
      throw new Error("token is not the invoker service account's");
    }
  };
}

const RunId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "run-watchdog", ...fields }));
}

export interface RunWatchdogDeps extends FollowUpDeps {
  runs: RunService;
  verify: InvokerTokenVerifier;
  /** The Verifying check (AI-181); its route is absent when unset. */
  verifying?: Pick<VerifyingChecks, "check">;
  /** The release run check (AI-199); its route is absent when unset. */
  release?: Pick<ReleaseService, "check">;
  /** The weekly system reviews' pass (AI-588); its route is absent when unset. */
  weeklyReviews?: Pick<WeeklyReviewService, "pass" | "scheduleNext">;
  /** AI-1117: the weekly Improve pass, run on the weekly review pass's chain; absent: none. */
  improve?: Pick<ImproveService, "pass"> | null;
  /** Autopilot's check of a waiting epic breakdown (AI-720); its route is absent when unset. */
  autopilotDrafts?: Pick<AutopilotDrafts, "check">;
  /** Autopilot's pass after a failed dispatch (AI-924); its route is absent when unset. */
  autopilotTasks?: Pick<AutopilotTasks, "pass">;
  /**
   * AI-917: dispatches every project (queued starts first), called just after GitHub's API limit
   * resets; its route is absent when unset.
   */
  dispatchAll?: () => Promise<number>;
  /** AI-1082: one project's build-queue tick (never throws); its route is absent when unset. */
  dispatch?: (projectId: string) => Promise<unknown>;
  /** A queued epic breakdown approval's finish (AI-894); its route is absent when unset. */
  breakdowns?: Pick<EpicBreakdownService, "finishQueued">;
  /** A queued plan change approval's finish (AI-896); its route is absent when unset. */
  planChanges?: Pick<PlanChangeService, "finishQueued">;
  /** A queued config change accept's PR (AI-897); its route is absent when unset. */
  configProposals?: Pick<ConfigProposals, "finishAccept">;
  /** One project's open PR pass after a settings apply (AI-995); its route is absent when unset. */
  openPrs?: Pick<OpenPrPass, "projectPass">;
  /** AI-1512: the hourly repair pass and each project's repair; their routes are absent when unset. */
  repairs?: Pick<RepairPass, "scheduleNext" | "pass" | "project"> | null;
  /**
   * AI-1163: asks for the weekly eval run after each hourly repair pass, so a run held by the quota
   * reserve or another run starts within the hour once it may. Never throws.
   */
  weeklyEval?: (() => Promise<unknown>) | null;
  /** AI-1292: queues Autopilot's due ideas reviews, asked by the hourly repair pass. */
  ideaReviews?: (() => Promise<unknown>) | null;
  /** AI-966: a project's settings apply after GitHub's limit resets; its route is absent when unset. */
  settingsRetry?: Pick<BaselineSettingsService, "retry">;
  /** AI-1059: a project's one automatic update retry; its route is absent when unset. */
  updateRetry?: Pick<BaselineDriftService, "retryUpdate">;
  /** AI-1141: the source's ruleset check after a merge; throws to be delivered again. */
  sourceRuleset?: ((pr: { number: number; mergeSha: string }) => Promise<unknown>) | null;
  /**
   * AI-1069: the weekly outcome guard, run on the weekly review pass's chain (never throws);
   * absent: none.
   */
  toleranceGuard?: Pick<ToleranceGuard, "pass"> | null;
  /** Weekly summaries (AI-593), written after each weekly review pass; absent: none. */
  summaries?: Pick<SystemReviewSummaryService, "pass">;
  now?: () => Date;
}

/**
 * AI-1059: a project's one automatic update retry; absent when unset. Its own function, so the watchdog's register
 * stays under the complexity cap.
 */
function registerUpdateRetry(
  app: Hono<AuthEnv>,
  updateRetry: Pick<BaselineDriftService, "retryUpdate"> | undefined,
  verified: (authorization: string | undefined, subject: string) => Promise<boolean>,
  limiter: FixedWindowLimiter,
): void {
  if (!updateRetry) return;
  app.post(UPDATE_RETRY_PATH, async (c) => {
    // The token first, so an unauthenticated caller learns nothing from the path.
    if (!(await verified(c.req.header("authorization"), "update-retry"))) {
      return c.json({ error: "unauthenticated" }, 401);
    }
    const projectId = RunId.safeParse(c.req.param("projectId"));
    if (!projectId.success) return c.json({ error: "not found" }, 404);
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    // Never throws; a repo that fails again shows it in its rollout row and queues no retry.
    const outcomes = await updateRetry.retryUpdate(projectId.data);
    const results = outcomes.map((o) => ({ repo: o.repo, result: o.result }));
    log("INFO", "update retry done", { projectId: projectId.data, results });
    return c.json({ results }, 200);
  });
}

/**
 * AI-1141: the source repo's ruleset check, queued by the merge webhook. A failure answers 503, so
 * the queue delivers it again until the PR's changed files are read; it is idempotent (one open
 * ticket, refreshed). Absent when unset.
 */
function registerSourceRuleset(
  app: Hono<AuthEnv>,
  sourceRuleset: RunWatchdogDeps["sourceRuleset"],
  verified: (authorization: string | undefined, subject: string) => Promise<boolean>,
  limiter: FixedWindowLimiter,
): void {
  if (!sourceRuleset) return;
  app.post(SOURCE_RULESET_PATH, async (c) => {
    if (!(await verified(c.req.header("authorization"), "source-ruleset"))) {
      return c.json({ error: "unauthenticated" }, 401);
    }
    const number = Number(c.req.param("number"));
    const mergeSha = c.req.param("sha");
    if (!Number.isInteger(number) || number < 1 || !/^[0-9a-f]{40}$/.test(mergeSha)) {
      return c.json({ error: "not found" }, 404);
    }
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    try {
      await sourceRuleset({ number, mergeSha });
    } catch (err) {
      log("WARNING", "source ruleset check failed; the queue tries again", {
        number,
        error: String(err),
      });
      return c.json({ error: "failed" }, 503);
    }
    return c.json({ done: true }, 200);
  });
}

/**
 * AI-1512: the hourly repair pass, which only queues, and each project's repair task, which runs
 * within its own request. Absent when unset.
 */
function registerRepairs(
  app: Hono<AuthEnv>,
  deps: Pick<RunWatchdogDeps, "repairs" | "weeklyEval" | "ideaReviews">,
  verified: (authorization: string | undefined, subject: string) => Promise<boolean>,
  limiter: FixedWindowLimiter,
): void {
  const repairs = deps.repairs;
  if (!repairs) return;
  app.post(REPAIR_PASS_PATH, async (c) => {
    if (!(await verified(c.req.header("authorization"), "repair-pass"))) {
      return c.json({ error: "unauthenticated" }, 401);
    }
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    // Queued first, so a pass that dies midway still has a next one.
    const next = await repairs.scheduleNext();
    const projects = await repairs.pass();
    // The pass answers even if the weekly ask fails; the next pass asks again.
    await deps.weeklyEval?.().catch(() => undefined);
    // AI-1292: and queues the due ideas reviews (quick: each runs as its own queued check).
    await deps.ideaReviews?.().catch(() => undefined);
    log("INFO", "repair pass delivered", { next, projects });
    return c.json({ next, projects }, 200);
  });

  app.post(REPAIR_PROJECT_PATH, async (c) => {
    const projectId = RunId.safeParse(c.req.param("projectId"));
    if (!projectId.success) return c.json({ error: "not found" }, 404);
    if (!(await verified(c.req.header("authorization"), projectId.data))) {
      return c.json({ error: "unauthenticated" }, 401);
    }
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    // Never throws, so the queue doesn't repeat it: a failed repair waits for the next hour.
    const result = await repairs.project(projectId.data);
    const prs = result?.openPrs?.prs ?? [];
    log("INFO", "project repair delivered", {
      projectId: projectId.data,
      skipped: result?.openPrs?.skipped ?? null,
      prs: prs.length,
      offered: prs.filter((r) => r.actions.includes("offered")).length,
      stalls: result?.stalls?.stalls ?? null,
    });
    return c.json({ result }, 200);
  });
}

export function registerRunWatchdog(app: Hono<AuthEnv>, deps: RunWatchdogDeps): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(RUN_WATCHDOG_RATE_LIMIT, 60_000, () => now().getTime());

  /** True when the call carries the invoker's token; logs a refusal. */
  const verified = async (authorization: string | undefined, subject: string) => {
    const match = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      await deps.verify(match[1]);
      return true;
    } catch {
      log("WARNING", "watchdog token rejected", { subject });
      return false;
    }
  };

  // AI-1088: a create's baseline PRs, a held accept's repair refine and a closed ticket's follow-ups.
  registerFollowUps(app, deps, async (authorization, subject) => {
    if (!(await verified(authorization, subject))) return "unauthenticated";
    return limiter.tryTake() ? "ok" : "rate_limited";
  });

  app.post(RUN_WATCHDOG_PATH, async (c) => {
    const runId = RunId.safeParse(c.req.param("runId"));
    if (!runId.success) return c.json({ error: "not found" }, 404);
    if (!(await verified(c.req.header("authorization"), runId.data))) {
      return c.json({ error: "unauthenticated" }, 401);
    }
    // After verification, so unauthenticated floods can't use up the cap.
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    const outcome = await deps.runs.checkDeadline(runId.data);
    log("INFO", "watchdog check done", { runId: runId.data, outcome });
    // Early: a non-2xx makes the queue deliver it again later (its retry policy).
    return c.json({ outcome }, outcome === "early" ? 503 : 200);
  });

  app.post(RUNNER_CHECK_PATH, async (c) => {
    const runId = RunId.safeParse(c.req.param("runId"));
    if (!runId.success) return c.json({ error: "not found" }, 404);
    if (!(await verified(c.req.header("authorization"), runId.data))) {
      return c.json({ error: "unauthenticated" }, 401);
    }
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    // A failed store or queue call throws (500), so the queue delivers the check again.
    const outcome = await deps.runs.checkRunner(runId.data);
    log("INFO", "runner check done", { runId: runId.data, outcome });
    return c.json({ outcome }, 200);
  });

  const verifying = deps.verifying;
  if (verifying) {
    app.post(VERIFYING_CHECK_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      const ticketId = RunId.safeParse(c.req.param("ticketId"));
      if (!projectId.success || !ticketId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), ticketId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      const outcome = await verifying.check(projectId.data, ticketId.data);
      log("INFO", "verifying check done", {
        projectId: projectId.data,
        ticketId: ticketId.data,
        outcome,
      });
      // Early: a non-2xx makes the queue deliver it again later (its retry policy).
      return c.json({ outcome }, outcome === "early" ? 503 : 200);
    });
  }

  const release = deps.release;
  if (release) {
    app.post(RELEASE_CHECK_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      const requestId = RunId.safeParse(c.req.param("requestId"));
      if (!projectId.success || !requestId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), requestId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      const outcome = await release.check(projectId.data, requestId.data);
      log("INFO", "release check done", {
        projectId: projectId.data,
        requestId: requestId.data,
        outcome,
      });
      return c.json({ outcome }, 200);
    });
  }

  const weekly = deps.weeklyReviews;
  if (weekly) {
    app.post(WEEKLY_REVIEWS_PASS_PATH, async (c) => {
      if (!(await verified(c.req.header("authorization"), "weekly-reviews"))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      // Queued first, so a pass that dies midway still has a next one.
      const next = await weekly.scheduleNext();
      const results = await weekly.pass();
      // AI-593: then each project whose week of reviews landed gets its summary (capped per pass).
      const summaries = deps.summaries ? await deps.summaries.pass() : [];
      // AI-1117: and each project's weekly Improve task (one a week; never throws).
      const improve = deps.improve ? await deps.improve.pass() : [];
      // AI-1069: and each project's weekly outcome check (one drop a week at most; never throws).
      const tolerance = deps.toleranceGuard ? await deps.toleranceGuard.pass() : [];
      log("INFO", "weekly review pass delivered", {
        next,
        started: results.filter((r) => r.outcome === "started").length,
        summaries: summaries.filter((r) => r.outcome === "written").length,
        improveStarted: improve.filter((r) => r.outcome === "started").length,
        toleranceLowered: tolerance.filter((r) => r.outcome === "lowered").length,
      });
      return c.json({ next, results, summaries, improve, tolerance }, 200);
    });
  }

  const openPrs = deps.openPrs;
  if (openPrs) {
    app.post(OPEN_PR_PROJECT_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      if (!projectId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), projectId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      // Never throws; it queues nothing, so a failed pass waits for the hourly one.
      const result = await openPrs.projectPass(projectId.data);
      log("INFO", "open PR project pass delivered", {
        projectId: projectId.data,
        skipped: result?.skipped ?? null,
        prs: result?.prs.length ?? 0,
        fixStarted: result?.fixStarted ?? null,
      });
      return c.json({ result }, 200);
    });
  }

  const dispatchAll = deps.dispatchAll;
  if (dispatchAll) {
    app.post(GITHUB_LIMIT_PATH, async (c) => {
      if (!(await verified(c.req.header("authorization"), "github-limit"))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      const projects = await dispatchAll();
      log("INFO", "dispatch after GitHub's limit reset", { projects });
      return c.json({ projects }, 200);
    });
  }

  const dispatch = deps.dispatch;
  if (dispatch) {
    app.post(DISPATCH_CHECK_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      if (!projectId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), projectId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      // A 429 makes the queue deliver it again later; the tick reads the project's own state.
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      await dispatch(projectId.data);
      return c.json({ dispatched: true }, 200);
    });
  }

  const settingsRetry = deps.settingsRetry;
  if (settingsRetry) {
    app.post(SETTINGS_RETRY_PATH, async (c) => {
      // The token first, so an unauthenticated caller learns nothing from the path.
      if (!(await verified(c.req.header("authorization"), "settings-retry"))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      const projectId = RunId.safeParse(c.req.param("projectId"));
      const attempt = Number(c.req.param("attempt"));
      if (
        !projectId.success ||
        !Number.isInteger(attempt) ||
        attempt < 1 ||
        attempt > SETTINGS_RETRY_ATTEMPTS_MAX
      )
        return c.json({ error: "not found" }, 404);
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      // Never throws; a repo still limited queues the next try itself.
      const results = await settingsRetry.retry(projectId.data, attempt);
      log("INFO", "settings retry done", {
        projectId: projectId.data,
        attempt,
        results: results.map((r) => ({ repo: r.repo, result: r.result })),
      });
      return c.json({ results: results.map((r) => ({ repo: r.repo, result: r.result })) }, 200);
    });
  }

  registerRepairs(app, deps, verified, limiter);
  registerUpdateRetry(app, deps.updateRetry, verified, limiter);
  registerSourceRuleset(app, deps.sourceRuleset, verified, limiter);

  const drafts = deps.autopilotDrafts;
  if (drafts) {
    app.post(AUTOPILOT_DRAFT_CHECK_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      const epicId = RunId.safeParse(c.req.param("epicId"));
      if (!projectId.success || !epicId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), epicId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      const outcome = await drafts.check(projectId.data, epicId.data);
      log("INFO", "autopilot draft check done", {
        projectId: projectId.data,
        epicId: epicId.data,
        outcome,
      });
      // Early: a non-2xx makes the queue deliver it again later (its retry policy).
      return c.json({ outcome }, outcome === "early" ? 503 : 200);
    });
  }

  const breakdowns = deps.breakdowns;
  if (breakdowns) {
    app.post(BREAKDOWN_APPROVE_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      const epicId = RunId.safeParse(c.req.param("epicId"));
      if (!projectId.success || !epicId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), epicId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      // A failure throws (500), so the queue delivers it again and the approval resumes.
      const outcome = await breakdowns.finishQueued(projectId.data, epicId.data);
      log("INFO", "queued breakdown approval done", {
        projectId: projectId.data,
        epicId: epicId.data,
        outcome,
      });
      return c.json({ outcome }, 200);
    });
  }

  const planChanges = deps.planChanges;
  if (planChanges) {
    app.post(PLAN_APPROVE_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      if (!projectId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), projectId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      // A failure throws (500), so the queue delivers it again and the approval resumes.
      const outcome = await planChanges.finishQueued(projectId.data);
      log("INFO", "queued plan change approval done", { projectId: projectId.data, outcome });
      return c.json({ outcome }, 200);
    });
  }

  const configProposals = deps.configProposals;
  if (configProposals) {
    app.post(CONFIG_ACCEPT_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      const changeId = RunId.safeParse(c.req.param("changeId"));
      if (!projectId.success || !changeId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), changeId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      // A failure is stored on the changes for Andy's retry, not thrown: the queue doesn't repeat it.
      const outcome = await configProposals.finishAccept(projectId.data, changeId.data);
      log("INFO", "queued config change accept done", {
        projectId: projectId.data,
        changeId: changeId.data,
        outcome,
      });
      return c.json({ outcome }, 200);
    });
  }

  const tasks = deps.autopilotTasks;
  if (tasks) {
    app.post(AUTOPILOT_RETRY_CHECK_PATH, async (c) => {
      const projectId = RunId.safeParse(c.req.param("projectId"));
      if (!projectId.success) return c.json({ error: "not found" }, 404);
      if (!(await verified(c.req.header("authorization"), projectId.data))) {
        return c.json({ error: "unauthenticated" }, 401);
      }
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      // The pass reads the project's own switch and flags; it never throws.
      const actions = await tasks.pass(projectId.data, null);
      log("INFO", "autopilot retry check done", {
        projectId: projectId.data,
        actions: actions.length,
      });
      return c.json({ actions: actions.length }, 200);
    });
  }
}

/**
 * Listed in `public-routes.ts` (AI-145): the watchdog queue presents a Google OIDC token for the
 * invoker service account. Absent when the watchdog is not configured.
 */
export const publicRoutes: RouteModule = (app, s) => {
  const watchdog = s.deps.watchdog;
  if (!watchdog) return;
  const openPrs = openPrPass(s);
  const repairs = repairPass(s, openPrs);
  registerRunWatchdog(app, {
    ...(openPrs ? { openPrs } : {}),
    repairs,
    weeklyEval: weeklyEvalOf(s.taskEvals),
    ideaReviews: () => s.ideaReviews.autoPass(),
    ideaReview: (projectId) => s.ideaReviews.autoReview(projectId),
    runs: s.runs,
    projects: s.projects,
    tickets: s.service,
    verifying: s.verifying,
    ...(s.releaseRequests ? { release: s.releaseRequests } : {}),
    ...(s.weeklyReviews ? { weeklyReviews: s.weeklyReviews } : {}),
    improve: s.improve,
    toleranceGuard: toleranceGuard(s),
    ...(s.autopilotDrafts ? { autopilotDrafts: s.autopilotDrafts } : {}),
    ...(s.breakdowns ? { breakdowns: s.breakdowns } : {}),
    ...(s.planChanges ? { planChanges: s.planChanges } : {}),
    ...(s.configProposals ? { configProposals: s.configProposals } : {}),
    ...(s.autopilotTasks ? { autopilotTasks: s.autopilotTasks } : {}),
    settingsRetry: s.baselineSettings,
    updateRetry: s.baselineDrift,
    sourceRuleset: s.sourceRuleset,
    ...(s.systemReviewSummaries ? { summaries: s.systemReviewSummaries } : {}),
    dispatch: (projectId) => s.dispatchNext(projectId),
    // AI-917: one project's failure doesn't stop the others; dispatch never throws by design.
    dispatchAll: async () => {
      const projects = await s.tracker.listProjects();
      for (const p of projects) {
        await s.dispatchNext(p.id).catch((err: unknown) =>
          log("WARNING", "dispatch after GitHub's limit reset failed", {
            projectId: p.id,
            error: String(err),
          }),
        );
      }
      return projects.length;
    },
    verify:
      watchdog.verifyInvokerToken ??
      invokerTokenVerifier(watchdog.publicUrl, watchdog.invokerEmail),
    now: s.now,
  });
  // AI-588: each boot makes sure the next weekly review pass is queued (idempotent per pass time).
  void s.weeklyReviews?.scheduleNext();
  // AI-1512: and the next hourly repair pass (idempotent per hour).
  void repairs?.scheduleNext();
};
