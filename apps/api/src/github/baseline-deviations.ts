import type { BaselineConfigStore, BaselineDeviationsResponse } from "@andy/contracts";
import { baselineOverrides, resolveBaseline, type BaselineManifestView } from "@andy/domain";
import type { Hono } from "hono";
import type { AuthEnv } from "../auth";
import { BUNDLED_BASELINE_CATALOG } from "../baseline-config";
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
 * The control plane's own baseline deviations for the system security review (AI-627). The repo's
 * `.andy/baseline.json` mirror is text anyone who can commit there can edit; the review's `changes`
 * job (the one job with an OIDC token, never the agent's: ADR-0043) asks here and the review
 * compares the two (`platform/baseline/deviations.mjs --control-plane`). Same caller rule as the
 * system review's repo token (ADR-0197): a registered, enabled repo's `system-security-review.yml`
 * on `main`, running the platform's reusable workflow. Read-only: it issues no token.
 */

export const BASELINE_DEVIATIONS_PATH = "/github/baseline-deviations";

/**
 * The OIDC audience this route accepts: the service URL plus the path. `/github/token` accepts only
 * the bare service URL, so the review's `changes` job, which asks for this audience, can't use its
 * token to get a repo token (R-AI-491, R-AI-627).
 */
export function baselineDeviationsAudience(publicUrl: string): string {
  let end = publicUrl.length;
  while (end > 0 && publicUrl[end - 1] === "/") end--;
  return `${publicUrl.slice(0, end)}${BASELINE_DEVIATIONS_PATH}`;
}
/** Reads per instance per minute (ADR-0028): one per weekly run per repo is the need. */
export const BASELINE_DEVIATIONS_RATE_LIMIT = 30;

export interface BaselineDeviationsDeps {
  verify: ActionsTokenVerifier;
  registeredProject: RegisteredProject;
  configs: BaselineConfigStore;
  /** The platform files the control plane writes (its bundled manifest). */
  manifest?: BaselineManifestView;
  now: () => Date;
}

function log(severity: "INFO" | "WARNING", message: string, fields: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ severity, message, component: "baseline-deviations", ...fields }));
}

export function registerBaselineDeviations(app: Hono<AuthEnv>, deps: BaselineDeviationsDeps): void {
  const manifest = deps.manifest ?? BUNDLED_BASELINE_CATALOG.manifest;
  const limiter = new FixedWindowLimiter(BASELINE_DEVIATIONS_RATE_LIMIT, 60_000, () =>
    deps.now().getTime(),
  );

  app.get(BASELINE_DEVIATIONS_PATH, async (c) => {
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
      log("WARNING", "workflow may not read baseline deviations", { ...claims });
      return c.json({ error: "forbidden" }, 403);
    }
    // After verification, so unauthenticated floods can't use up the cap.
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    // The rule above already found the project; read it again for its id (cached index).
    const project = await deps.registeredProject(claims.repository);
    if (!project) return c.json({ error: "forbidden" }, 403);
    const config = await deps.configs.get(project.id);
    const body: BaselineDeviationsResponse = {
      repository: claims.repository,
      overrides: baselineOverrides(resolveBaseline(manifest, config), config),
    };
    log("INFO", "baseline deviations read", { repository: claims.repository });
    return c.json(body, 200);
  });
}

/** Listed in `public-routes.ts` (AI-145): the review's `changes` job presents an Actions OIDC token. */
export const publicRoutes: RouteModule = (app, s) => {
  const { verifyBaselineDeviationsToken } = s;
  if (!verifyBaselineDeviationsToken) return;
  const repoIndex = new RepoIndex(s.tracker, () => s.now().getTime());
  registerBaselineDeviations(app, {
    verify: verifyBaselineDeviationsToken,
    registeredProject: (repo) => repoIndex.projectFor(repo),
    configs: s.baselineConfigs,
    now: s.now,
  });
};
