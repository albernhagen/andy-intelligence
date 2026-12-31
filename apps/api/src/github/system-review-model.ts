import type { MergeMode, ModelCatalog } from "@andy/contracts";
import {
  effectiveMergeMode,
  modelIdFor,
  resolveWorkflowRoute,
  type EffectiveRouting,
} from "@andy/domain";
import type { Hono } from "hono";
import type { AuthEnv } from "../auth";
import { FixedWindowLimiter } from "../mcp/rate-limit";
import type { RouteModule } from "../services";
import {
  systemReviewEntry,
  type ActionsClaims,
  type ActionsTokenVerifier,
  type RegisteredProject,
} from "./token";
import { RepoIndex } from "./webhooks";

/**
 * The model the system security review runs on (AI-1046): the project's Weekly reviews group
 * (frontier by default), so the review changes model with Settings → Models like the other weekly
 * reviews. The review's `changes` job (the one job with an OIDC token, never the agent's: ADR-0043)
 * asks here and passes the answer to the agent step as `--model`. Same caller rule as the review's
 * repo token and its baseline deviations (ADR-0197): a registered, enabled repo's
 * `system-security-review.yml` on `main`, running the platform's reusable workflow. Read-only: it
 * issues no token and returns only a model id (AI-1420: the version the catalog names now) and the
 * project's merge mode (AI-1466).
 */

export const SYSTEM_REVIEW_MODEL_PATH = "/github/system-review-model";

/**
 * The OIDC audience this route accepts: the service URL plus the path, so its token can't get a
 * repo token at `/github/token` (bare service URL) or read the baseline deviations (R-AI-1046).
 */
export function systemReviewModelAudience(publicUrl: string): string {
  let end = publicUrl.length;
  while (end > 0 && publicUrl[end - 1] === "/") end--;
  return `${publicUrl.slice(0, end)}${SYSTEM_REVIEW_MODEL_PATH}`;
}

/** Reads per instance per minute (ADR-0028): one per weekly run per repo is the need. */
export const SYSTEM_REVIEW_MODEL_RATE_LIMIT = 30;

/** The answer: the model id, or null with why (the workflow then keeps its default). */
export interface SystemReviewModelResponse {
  repository: string;
  tier: string;
  model: string | null;
  reason: string | null;
  /**
   * AI-1466 (ADR-0735): the merge mode in force, Andy's choice of who reads a PR before it merges
   * (`manual` when none is saved). The review records that risk from it.
   */
  mergeMode: MergeMode;
}

export interface SystemReviewModelDeps {
  verify: ActionsTokenVerifier;
  registeredProject: RegisteredProject;
  routingOf: (projectId: string) => Promise<EffectiveRouting>;
  catalog: () => Promise<ModelCatalog>;
  now: () => Date;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "system-review-model", ...fields }));
}

export function registerSystemReviewModel(app: Hono<AuthEnv>, deps: SystemReviewModelDeps): void {
  const limiter = new FixedWindowLimiter(SYSTEM_REVIEW_MODEL_RATE_LIMIT, 60_000, () =>
    deps.now().getTime(),
  );

  app.get(SYSTEM_REVIEW_MODEL_PATH, async (c) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    let claims: ActionsClaims;
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      claims = await deps.verify(match[1]);
    } catch {
      log("WARNING", "actions token rejected");
      return c.json({ error: "unauthenticated" }, 401);
    }
    if (!(await systemReviewEntry(claims, deps.registeredProject))) {
      log("WARNING", "workflow may not read the system review model", { ...claims });
      return c.json({ error: "forbidden" }, 403);
    }
    // After verification, so unauthenticated floods can't use up the cap.
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    const project = await deps.registeredProject(claims.repository);
    if (!project) return c.json({ error: "forbidden" }, 403);
    const resolved = resolveWorkflowRoute("weekly-reviews", await deps.routingOf(project.id));
    const body: SystemReviewModelResponse = {
      repository: claims.repository,
      tier: resolved.tier,
      model: resolved.route ? modelIdFor(await deps.catalog(), resolved.route.model) : null,
      reason: resolved.route
        ? null
        : `no subscription route in the ${resolved.tier} tier: ${resolved.skipped.map((s) => s.reason).join("; ") || "the tier is empty"}`,
      mergeMode: effectiveMergeMode(project),
    };
    log("INFO", "system review model read", {
      repository: claims.repository,
      tier: body.tier,
      model: body.model,
      mergeMode: body.mergeMode,
    });
    return c.json(body, 200);
  });
}

/** Listed in `public-routes.ts` (AI-145): the review's `changes` job presents an Actions OIDC token. */
export const publicRoutes: RouteModule = (app, s) => {
  const { verifySystemReviewModelToken } = s;
  if (!verifySystemReviewModelToken) return;
  const repoIndex = new RepoIndex(s.tracker, () => s.now().getTime());
  registerSystemReviewModel(app, {
    verify: verifySystemReviewModelToken,
    registeredProject: (repo) => repoIndex.projectFor(repo),
    routingOf: (projectId) => s.runs.routingOf(projectId),
    catalog: () => s.modelCatalog.catalog(),
    now: s.now,
  });
};
