import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  BaselineConfigView,
  SetBaselineItemRequest,
  SetBaselineRequiredChecksRequest,
  SetCatchUpSkipRequest,
} from "@andy/contracts";
import type { BaselineCatalog, BaselineConfigService } from "@andy/domain";
import catchUpFile from "../../../platform/baseline/catch-up.json";
import rulesetMain from "../../../platform/baseline/github/ruleset-main.json";
import rulesetTagCreate from "../../../platform/baseline/github/ruleset-tag-create.json";
import rulesetTags from "../../../platform/baseline/github/ruleset-tags.json";
import manifestFile from "../../../platform/baseline/manifest.json";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * Project settings → Platform files config table (AI-586, ADR-0217): read every configurable item,
 * set one item's state, skip a manual update, name the project's own required checks (AI-795). The same `BaselineConfigService` as MCP
 * `get_baseline_config` and `set_setting` (`baselineItem`, `catchUpSkip`). Writes are owner-only (the
 * allow-listed sign-in is the only way to a `user:` actor) and land in Settings changes.
 */

/**
 * What can be configured: the manifest, rulesets and catch-ups this build ships. The control plane
 * deploys from the platform source repo's main, so this is the platform files the update PR writes.
 */
export const BUNDLED_BASELINE_CATALOG: BaselineCatalog = {
  manifest: manifestFile,
  rules: [rulesetMain, rulesetTags, rulesetTagCreate].flatMap((r) =>
    r.rules.map((rule) => `${r.name}/${rule.type}`),
  ),
  catchUps: catchUpFile.entries.map((e) => ({ id: e.id, title: e.title })),
  platformChecks: rulesetMain.rules.flatMap((r) =>
    r.type === "required_status_checks"
      ? (r.parameters?.required_status_checks ?? []).map((c) => c.context)
      : [],
  ),
};

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };
const ProjectParams = z.object({ projectId: z.string().regex(/^[a-z][a-z0-9]{0,9}$/) });
const body = <S extends z.ZodType>(schema: S) => ({
  body: { content: { "application/json": { schema } }, required: true },
});

const View = BaselineConfigView;
const writeResponses = {
  200: json(View, "The config after the change (unchanged when it set what was there)"),
  403: json(ErrorBody, "Only the owner, and never a security-floor item"),
  404: json(ErrorBody, "Unknown project"),
  409: json(ErrorBody, "Changed by another edit at the same time: read again"),
  422: json(
    ErrorBody,
    "Unknown item or manual update, no reason for off, keep-local or skip, or a bad required check",
  ),
};

const routes = {
  read: createRoute({
    ...secured,
    method: "get",
    path: "/api/projects/{projectId}/baseline-config",
    request: { params: ProjectParams },
    responses: {
      200: json(View, "Every configurable platform file and rule with its state"),
      404: json(ErrorBody, "Unknown project"),
    },
  }),
  setItem: createRoute({
    ...secured,
    method: "put",
    path: "/api/projects/{projectId}/baseline-config/items",
    request: {
      params: ProjectParams,
      ...body(SetBaselineItemRequest),
    },
    responses: writeResponses,
  }),
  setRequiredChecks: createRoute({
    ...secured,
    method: "put",
    path: "/api/projects/{projectId}/baseline-config/required-checks",
    request: {
      params: ProjectParams,
      ...body(SetBaselineRequiredChecksRequest),
    },
    responses: writeResponses,
  }),
  setCatchUpSkip: createRoute({
    ...secured,
    method: "put",
    path: "/api/projects/{projectId}/baseline-config/catch-up-skips",
    request: {
      params: ProjectParams,
      ...body(SetCatchUpSkipRequest),
    },
    responses: writeResponses,
  }),
};

export function registerBaselineConfigRoutes(
  app: OpenAPIHono<AuthEnv>,
  service: BaselineConfigService,
): void {
  app.openapi(routes.read, async (c) =>
    c.json(await service.read(c.req.valid("param").projectId), 200),
  );
  app.openapi(routes.setItem, async (c) =>
    c.json(
      await service.setItem(
        c.req.valid("param").projectId,
        c.req.valid("json"),
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
  app.openapi(routes.setRequiredChecks, async (c) =>
    c.json(
      await service.setRequiredChecks(
        c.req.valid("param").projectId,
        c.req.valid("json").checks,
        actorOf(c.get("identity")),
      ),
      200,
    ),
  );
  app.openapi(routes.setCatchUpSkip, async (c) => {
    const { catchUpId, reason } = c.req.valid("json");
    return c.json(
      await service.setCatchUpSkip(
        c.req.valid("param").projectId,
        catchUpId,
        reason,
        actorOf(c.get("identity")),
      ),
      200,
    );
  });
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) =>
  registerBaselineConfigRoutes(app, s.baselineConfig);
