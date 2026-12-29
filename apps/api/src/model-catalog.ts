import { createRoute, z, type OpenAPIHono } from "@hono/zod-openapi";
import {
  CatalogModelId,
  CONFIG_CHANGE_LIST_MAX,
  ConfigChange,
  ConfirmModelPriceRequest,
  ModelCatalog,
} from "@andy/contracts";
import type { ModelCatalogService } from "@andy/domain";
import { actorOf, type AuthEnv } from "./auth";
import type { RouteModule } from "./services";

/**
 * The model catalog (AI-477), under /api (sign-in + allow-list): which model each alias names now,
 * each model's price, and which were copied from the model they replaced (AI-1330: nothing waits
 * for Andy). Correcting a price is the owner's (`change_routing`), saved against the `updatedAt` read, and logged as a global
 * ConfigChange (entity `model-catalog`). The weekly refresh changes aliases; nothing here does.
 */

const ErrorBody = z.object({ error: z.string(), details: z.array(z.string()).optional() });
const json = <S extends z.ZodType>(schema: S, description: string) => ({
  content: { "application/json": { schema } },
  description,
});
const secured = { security: [{ bearer: [] }] };

export const ModelCatalogView = z
  .object({
    catalog: ModelCatalog,
    /** `default`: nothing stored yet (the code's catalog); `stored`: refreshed or corrected. */
    source: z.enum(["default", "stored"]),
    updatedAt: z.string().nullable(),
  })
  .openapi("ModelCatalogView");

const routes = {
  get: createRoute({
    ...secured,
    method: "get",
    path: "/api/models/catalog",
    responses: { 200: json(ModelCatalogView, "The catalog in force") },
  }),
  confirm: createRoute({
    ...secured,
    method: "put",
    path: "/api/models/catalog/{modelId}/price",
    request: {
      params: z.object({ modelId: CatalogModelId }),
      body: {
        content: { "application/json": { schema: ConfirmModelPriceRequest } },
        required: true,
      },
    },
    responses: {
      200: json(ModelCatalogView, "Price stored and logged"),
      403: json(ErrorBody, "Only the owner sets prices"),
      404: json(ErrorBody, "The catalog has no such model"),
      409: json(ErrorBody, "Changed since it was read (read again), or no store is configured"),
    },
  }),
  changes: createRoute({
    ...secured,
    method: "get",
    path: "/api/models/catalog/changes",
    request: {
      query: z.object({
        limit: z.coerce.number().int().min(1).max(CONFIG_CHANGE_LIST_MAX).optional(),
      }),
    },
    responses: { 200: json(z.array(ConfigChange), "The catalog's changes, newest first") },
  }),
};

export function registerModelCatalogRoutes(
  app: OpenAPIHono<AuthEnv>,
  catalog: ModelCatalogService,
): void {
  app.openapi(routes.get, async (c) => c.json(await catalog.read(), 200));

  app.openapi(routes.confirm, async (c) => {
    const { price, ifUpdatedAt } = c.req.valid("json");
    const { modelId } = c.req.valid("param");
    return c.json(
      await catalog.setPrice(modelId, price, ifUpdatedAt, actorOf(c.get("identity"))),
      200,
    );
  });

  app.openapi(routes.changes, async (c) =>
    c.json(await catalog.changeLog(c.req.valid("query").limit), 200),
  );
}

/** Listed in `api-routes.ts` (AI-145). */
export const apiRoutes: RouteModule = (app, s) => {
  registerModelCatalogRoutes(app, s.modelCatalog);
};
