import type { CatalogAlias, ModelCatalog } from "@andy/contracts";
import type { Hono } from "hono";
import type { AuthEnv } from "./auth";
import { FixedWindowLimiter } from "./mcp/rate-limit";
import type { RouteModule } from "./services";

/**
 * Which model version each Claude family name stands for now (AI-1420, ADR-0692):
 * `{ "models": { "sonnet": "claude-sonnet-5-6", … } }`. The PR review workflows, here and in
 * managed repos, read it before their agent starts (`scripts/review-model.mjs`), so a new version
 * reaches them with no edit. Public with no credential: a review job must hold no token of ours
 * next to PR code, and the answer is only public model names. It reads nothing from the request.
 */
export const CURRENT_MODELS_PATH = "/models/current";

/** Reads per instance per minute (ADR-0028); over it, a review falls back to the family name. */
export const CURRENT_MODELS_RATE_LIMIT = 120;

export interface CurrentModelsResponse {
  models: Partial<Record<CatalogAlias, string>>;
}

export function registerCurrentModels(
  app: Hono<AuthEnv>,
  deps: { catalog: () => Promise<ModelCatalog>; now: () => Date },
): void {
  const limiter = new FixedWindowLimiter(CURRENT_MODELS_RATE_LIMIT, 60_000, () =>
    deps.now().getTime(),
  );
  app.get(CURRENT_MODELS_PATH, async (c) => {
    if (!limiter.tryTake()) return c.json({ error: "rate limited" }, 429);
    const { aliases } = await deps.catalog();
    return c.json({ models: aliases } satisfies CurrentModelsResponse, 200);
  });
}

/** Listed in `public-routes.ts` (AI-145): no caller check, by design (R-AI-1420). */
export const publicRoutes: RouteModule = (app, s) =>
  registerCurrentModels(app, { catalog: () => s.modelCatalog.catalog(), now: s.now });
