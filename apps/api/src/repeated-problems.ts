import type { WorkTracker } from "@andy/contracts";
import { projectForRepo, repeatedProblemsForPr, type ConfigProposals } from "@andy/domain";
import type { Hono } from "hono";
import type { AuthEnv } from "./auth";
import type { ActionsTokenVerifier } from "./github/token";
import type { RouteModule } from "./services";
import { FixedWindowLimiter } from "./mcp/rate-limit";

/**
 * The "Repeated problems" PR check (AI-519): the `repeated-problems.yml` baseline workflow calls
 * this on every PR push with its Actions OIDC token (ADR-0019 pattern). It runs the project's
 * capped automatic sweep (AI-515: once per project per 10 minutes, 5 s box, 0 model calls) and
 * answers with the project's repeated problems waiting for its next Improve run (AI-1118) as kind
 * slugs and counts, flagging the ones this PR is evidence for. No body is read; the repo and PR
 * come only from the token. Never a gate: a failed read answers an empty list.
 */

export const REPEATED_PROBLEMS_PATH = "/review/repeated-problems";
/** Checks answered per instance per minute (max 2 instances; ADR-0028, ADR-0191). */
export const REPEATED_PROBLEMS_RATE_LIMIT = 60;

/** The caller from the check workflow's `workflow_ref`; null for any other workflow. */
export function repeatedProblemsCaller(claims: {
  repository: string;
  workflow_ref: string;
}): { repo: string; pullNumber: number } | null {
  const m =
    /^([A-Za-z0-9-]{1,39}\/[A-Za-z0-9._-]{1,100})\/\.github\/workflows\/repeated-problems\.yml@refs\/pull\/([1-9][0-9]{0,8})\/merge$/.exec(
      claims.workflow_ref,
    );
  if (!m || m[1] !== claims.repository) return null;
  return { repo: m[1], pullNumber: Number(m[2]) };
}

export interface RepeatedProblemsDeps {
  tracker: Pick<WorkTracker, "listProjects">;
  proposals: Pick<ConfigProposals, "autoSweep" | "listForImprove">;
  verify: ActionsTokenVerifier;
  now?: () => Date;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "repeated-problems", ...fields }));
}

/** Registered with the GitHub App and the config proposals service; listed in `public-routes.ts`. */
export const publicRoutes: RouteModule = (app, s) => {
  if (!s.verifyActionsToken || !s.configProposals) return;
  registerRepeatedProblems(app, {
    tracker: s.deps.tracker,
    proposals: s.configProposals,
    verify: s.verifyActionsToken,
    now: s.now,
  });
};

export function registerRepeatedProblems(app: Hono<AuthEnv>, deps: RepeatedProblemsDeps): void {
  const now = deps.now ?? (() => new Date());
  const limiter = new FixedWindowLimiter(REPEATED_PROBLEMS_RATE_LIMIT, 60_000, () =>
    now().getTime(),
  );

  app.post(REPEATED_PROBLEMS_PATH, async (c) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    let claims;
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      claims = await deps.verify(match[1]);
    } catch {
      log("WARNING", "actions token rejected");
      return c.json({ error: "unauthenticated" }, 401);
    }
    const caller = repeatedProblemsCaller(claims);
    if (!caller) {
      log("WARNING", "not the repeated-problems workflow", { ...claims });
      return c.json({ error: "forbidden" }, 403);
    }
    // After verification, so unauthenticated floods can't use up the cap.
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    const project = projectForRepo(await deps.tracker.listProjects(), caller.repo);
    if (!project) {
      log("WARNING", "repeated-problems check from a repo in no project", { repo: caller.repo });
      return c.json({ error: "forbidden" }, 403);
    }
    // Capped and never throws (AI-515); null when the project was swept recently.
    const sweep = await deps.proposals.autoSweep(project.id);
    let waiting: Awaited<ReturnType<ConfigProposals["listForImprove"]>> = [];
    try {
      waiting = await deps.proposals.listForImprove(project.id);
    } catch (err) {
      // AI-1118: the check never fails on it; the next PR push reads again.
      log("WARNING", "repeated problems not read", { projectId: project.id, error: String(err) });
    }
    const problems = repeatedProblemsForPr(waiting, caller.repo, caller.pullNumber);
    log("INFO", "repeated-problems check answered", {
      projectId: project.id,
      repo: caller.repo,
      pullNumber: caller.pullNumber,
      swept: sweep !== null,
      problems: problems.length,
    });
    return c.json({ projectId: project.id, swept: sweep !== null, problems }, 200);
  });
}
