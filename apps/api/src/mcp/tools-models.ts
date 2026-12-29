import { CatalogModelId, ModelPrice } from "@andy/contracts";
import { DomainError, aliasEvalView, aliasesOf, formatModelPrice } from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Run, ToolDeps } from "./tool-deps";

/**
 * The model catalog (AI-477), the same reads and rule as `GET /api/models/catalog`, its price
 * correction and Settings → Default models (AI-40 parity). Nothing waits for Andy (AI-1330).
 */
export function registerModelTools(server: McpServer, deps: ToolDeps, run: Run): void {
  const catalog = deps.modelCatalog;
  if (!catalog) return;

  server.registerTool(
    "get_model_catalog",
    {
      description:
        "The model catalog: which model each alias (opus, sonnet, haiku, fable) names now, and every priced model with its API list price (USD per million tokens: input, output, cache read, cache write), the aliases naming it and `priceFrom` (the model its price was copied from, or null for a list price). Once a week the model refresh moves an alias to its family's newest listed version on its own, in every project, and copies the replaced model's price; nothing waits for Andy to confirm. A route naming a full model id stays pinned. A model's `eval` (AI-703): the task eval run the refresh started when that version took an alias, with `state` (not_started, running, stopped, finished, gone), `line` (the web sentence), `passRate`, `costPerPassedUsd` and `before` (the last finished run on the same models from before the move, or null); null when no move started a run. `checkedAt`: the last successful provider read. `updatedAt`: pass it to confirm_model_price to correct a price.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run(async () => {
        const read = await catalog.read();
        const c = read.catalog;
        const models = Object.values(c.models);
        const evalRuns = models.some((m) => m.eval?.runId) ? await recentEvalRuns(deps) : [];
        return {
          aliases: c.aliases,
          models: models.map((m) => ({
            ...m,
            aliases: aliasesOf(c, m.id),
            shown: formatModelPrice(m.price),
            eval: m.eval
              ? aliasEvalView(m.eval, evalRuns.find((r) => r.id === m.eval?.runId) ?? null)
              : null,
          })),
          checkedAt: c.checkedAt,
          source: read.source,
          updatedAt: read.updatedAt,
        };
      }),
  );

  server.registerTool(
    "confirm_model_price",
    {
      description:
        "Corrects a catalog model's API list price (USD per million tokens), e.g. when a new version's copied price is wrong; it then counts as a list price. Andy only. Saved against `ifUpdatedAt` from get_model_catalog: a change in between is refused (read again). Logged in the catalog's change log. Chat spend checks and run costs use the new price within a minute. Nothing spends money from this.",
      inputSchema: {
        model: CatalogModelId.describe("The model id, e.g. claude-fable-5-3."),
        inputUsdPerMTok: ModelPrice.shape.inputUsdPerMTok,
        outputUsdPerMTok: ModelPrice.shape.outputUsdPerMTok,
        cacheReadUsdPerMTok: ModelPrice.shape.cacheReadUsdPerMTok,
        cacheWriteUsdPerMTok: ModelPrice.shape.cacheWriteUsdPerMTok.describe(
          "The 5-minute cache write price (usually 1.25 × input).",
        ),
        ifUpdatedAt: z.string().nullable().describe("`updatedAt` from get_model_catalog."),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ model, ifUpdatedAt, ...price }) =>
      run(async () => {
        const saved = await catalog.setPrice(model, price, ifUpdatedAt, deps.actor);
        return { model: saved.catalog.models[model], updatedAt: saved.updatedAt };
      }),
  );
}

/** The recent eval runs for each model's eval line; none when the caller can't read them. */
async function recentEvalRuns(deps: ToolDeps) {
  if (!deps.taskEvals) return [];
  try {
    return await deps.taskEvals.list(deps.actor);
  } catch (err) {
    if (err instanceof DomainError) return [];
    throw err;
  }
}
