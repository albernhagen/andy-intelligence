import {
  REVIEW_VERDICT_LIMITS,
  ReviewVerdictReport,
  type CodeHost,
  type Project,
  type ReportedFindings,
  type ReviewFindingLog,
  type ReviewerRole,
  type WorkTracker,
} from "@andy/contracts";
import {
  fileReviewPlatformFeedback,
  markPlatformFindings,
  namesPlatformFile,
  projectForRepo,
  type MainReviewFindings,
} from "@andy/domain";
import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AuthEnv } from "./auth";
import type { ActionsTokenVerifier } from "./github/token";
import { PLATFORM_PROJECT_ID, type RouteModule, type Services } from "./services/types";
import { FixedWindowLimiter } from "./mcp/rate-limit";

/**
 * Review findings in (ADR-0097 PR B, ADR-0019 pattern): each PR review verdict's findings,
 * posted by the review workflow's `record-findings` job with its Actions OIDC token. Who is
 * calling comes only from the token: the repo, the PR (`refs/pull/<n>/merge`) and the reviewer
 * (the workflow file). The body carries the head SHA and findings, checked and capped; their
 * text is untrusted data. Stored findings feed the config proposals sweep (ADR-0097).
 *
 * AI-684 (ADR-0562): in a managed project, a finding on a platform-managed file the PR didn't
 * change is stored marked `platform` (the PR's files read here, one code host read, only when a
 * finding names such a file) and filed as platform feedback in project AI, capped.
 *
 * AI-1518 (ADR-0762): a PR reviewed from the default branch is refused here, since its own workflow
 * is the caller. Its findings come with the review run's report (`recordMainReview`), through the
 * same `recordReviewFindings`.
 */

export const REVIEW_FINDINGS_PATH = "/review/findings";
/** Verdicts accepted per instance per minute (max 2 instances; ADR-0028). */
export const REVIEW_FINDINGS_RATE_LIMIT = 60;
const BODY_MAX_BYTES = 64 * 1024;

const ROLE_SEVERITIES: Record<ReviewerRole, readonly string[]> = {
  security: ["critical", "high", "medium", "low", "info"],
  adversarial: ["blocker", "should-fix", "question"],
};

/** A finding's severity the reviewer doesn't use: the whole verdict is refused. */
export const foreignSeverity = (reviewer: ReviewerRole, findings: ReportedFindings): boolean =>
  findings.some((f) => !ROLE_SEVERITIES[reviewer].includes(f.severity));

/** The verdict's caller from a review workflow's `workflow_ref`; null for any other workflow. */
export function reviewCaller(claims: {
  repository: string;
  workflow_ref: string;
}): { repo: string; pullNumber: number; reviewer: ReviewerRole } | null {
  const m =
    /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/\.github\/workflows\/(security|adversarial)-review\.yml@refs\/pull\/([1-9][0-9]{0,8})\/merge$/.exec(
      claims.workflow_ref,
    );
  if (!m || m[1] !== claims.repository) return null;
  return { repo: m[1], reviewer: m[2] as ReviewerRole, pullNumber: Number(m[3]) };
}

/** What recording one verdict's findings needs. */
export interface ReviewRecorderDeps {
  log: ReviewFindingLog;
  tracker: Pick<WorkTracker, "listProjects">;
  now?: (() => Date) | undefined;
  /** AI-515: sweeps the project for repeated problems after a verdict lands; capped, never throws. */
  afterVerdict?: ((projectId: string) => Promise<unknown>) | undefined;
  /** AI-684: the PR's files, to mark platform findings; null without GitHub (none marked). */
  host?: (() => Promise<Pick<CodeHost, "listChangedFiles"> | null>) | undefined;
  /** AI-684: files platform findings as platform feedback in project AI; absent: not filed. */
  platformFeedback?:
    | ((
        project: Pick<Project, "id" | "key">,
        verdict: Parameters<typeof fileReviewPlatformFeedback>[2],
      ) => Promise<unknown>)
    | undefined;
}

export interface ReviewFindingsDeps extends ReviewRecorderDeps {
  verify: ActionsTokenVerifier;
  /** AI-1518: whether the PR is reviewed from the default branch; absent: no PR is. */
  reviewedFromMain?:
    ((projectId: string, repo: string, pullNumber: number) => Promise<boolean>) | undefined;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "review-findings", ...fields }));
}

/** The recorder's parts from the app's services; null without a findings log. */
function recorderDeps(s: Services): ReviewRecorderDeps | null {
  if (!s.deps.reviewFindings) return null;
  const proposals = s.configProposals;
  return {
    log: s.deps.reviewFindings,
    tracker: s.deps.tracker,
    now: s.now,
    afterVerdict: proposals ? (projectId) => proposals.autoSweep(projectId) : undefined,
    host: async () => (s.connection ? s.connection.codeHost() : null),
    platformFeedback: (project, verdict) =>
      fileReviewPlatformFeedback(
        {
          tracker: s.deps.tracker,
          tickets: s.service,
          platformProjectId: PLATFORM_PROJECT_ID,
          now: s.now,
        },
        project,
        verdict,
      ),
  };
}

/** Registered with the GitHub App and a findings log; listed in `public-routes.ts` (AI-145). */
export const publicRoutes: RouteModule = (app, s) => {
  const recorder = recorderDeps(s);
  if (!s.verifyActionsToken || !recorder) return;
  const reviews = s.reviewDispatches;
  registerReviewFindings(app, {
    ...recorder,
    verify: s.verifyActionsToken,
    reviewedFromMain: reviews
      ? (projectId, repo, number) => reviews.reviewedFromMain({ projectId, repo, pr: { number } })
      : undefined,
  });
};

/** AI-1518: records what a review run from the default branch found; no findings log: nothing. */
export async function recordMainReview(s: Services, review: MainReviewFindings): Promise<void> {
  const deps = recorderDeps(s);
  if (!deps) return;
  const { repo, pullNumber, reviewer, headSha, findings } = review;
  const project = projectForRepo(await deps.tracker.listProjects(), repo);
  if (project?.id !== review.projectId) throw new Error("the repo left its project");
  await recordReviewFindings(deps, project, { repo, pullNumber, reviewer }, { headSha, findings });
}

/**
 * AI-684: the findings with platform ones marked. Only a managed project's verdict naming a
 * platform-managed file reads the PR's files; a failed read marks none (they count as before).
 */
async function withPlatformMarks<F extends { file: string | null; severity: string }>(
  deps: ReviewRecorderDeps,
  project: Pick<Project, "id">,
  caller: { repo: string; pullNumber: number },
  findings: F[],
): Promise<(F & { platform?: true })[]> {
  if (project.id === PLATFORM_PROJECT_ID || !deps.host || !namesPlatformFile(findings)) {
    return findings;
  }
  try {
    const host = await deps.host();
    const files = host ? await host.listChangedFiles(caller.repo, caller.pullNumber) : null;
    return markPlatformFindings(findings, files);
  } catch (err) {
    log("WARNING", "changed files not read: no platform findings marked", { error: String(err) });
    return findings;
  }
}

/** Stores one checked verdict in place of the reviewer's last one on the PR, then acts on it. */
async function recordReviewFindings(
  deps: ReviewRecorderDeps,
  project: Pick<Project, "id" | "key">,
  caller: { repo: string; pullNumber: number; reviewer: ReviewerRole },
  report: ReviewVerdictReport,
): Promise<void> {
  const identity = {
    projectId: project.id,
    ...caller,
    headSha: report.headSha,
    recordedAt: (deps.now?.() ?? new Date()).toISOString(),
  };
  const findings = await withPlatformMarks(deps, project, caller, report.findings);
  await deps.log.recordVerdict(
    { ...identity, findings: findings.map((f) => ({ ...identity, ...f })) },
    REVIEW_VERDICT_LIMITS.perProject,
  );
  log("INFO", "review verdict recorded", { ...identity, findings: findings.length });
  await deps.afterVerdict?.(project.id);
  if (findings.some((f) => f.platform)) {
    await deps.platformFeedback?.(project, { ...caller, findings }).catch((err: unknown) => {
      log("WARNING", "platform feedback not filed", { error: String(err) });
    });
  }
}

export function registerReviewFindings(app: Hono<AuthEnv>, deps: ReviewFindingsDeps): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(REVIEW_FINDINGS_RATE_LIMIT, 60_000, () => now().getTime());

  app.post(
    REVIEW_FINDINGS_PATH,
    bodyLimit({
      maxSize: BODY_MAX_BYTES,
      onError: (c) => c.json({ error: "request body too large" }, 413),
    }),
    async (c) => {
      const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
      let claims;
      try {
        if (!match?.[1]) throw new Error("no bearer token");
        claims = await deps.verify(match[1]);
      } catch {
        log("WARNING", "actions token rejected");
        return c.json({ error: "unauthenticated" }, 401);
      }
      const caller = reviewCaller(claims);
      if (!caller) {
        log("WARNING", "not a review workflow", { ...claims });
        return c.json({ error: "forbidden" }, 403);
      }
      // After verification, so unauthenticated floods can't use up the cap.
      if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
      const project = projectForRepo(await deps.tracker.listProjects(), caller.repo);
      if (!project) {
        log("WARNING", "review findings from a repo in no project", { repo: caller.repo });
        return c.json({ error: "forbidden" }, 403);
      }
      const { repo, pullNumber } = caller;
      try {
        if (await deps.reviewedFromMain?.(project.id, repo, pullNumber)) {
          log("WARNING", "findings refused: the PR is reviewed from main", { ...caller });
          return c.json({ error: "forbidden" }, 403);
        }
      } catch (err) {
        log("WARNING", "who reviews the PR wasn't read", { ...caller, error: String(err) });
        return c.json({ error: "try again later" }, 503);
      }
      const body = ReviewVerdictReport.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid verdict" }, 400);
      if (foreignSeverity(caller.reviewer, body.data.findings)) {
        return c.json({ error: `a severity the ${caller.reviewer} review doesn't use` }, 400);
      }
      await recordReviewFindings(deps, project, caller, body.data);
      return c.json({ recorded: body.data.findings.length }, 201);
    },
  );
}
