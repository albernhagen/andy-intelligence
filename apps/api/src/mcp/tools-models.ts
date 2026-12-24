import { CatalogModelId, ModelPrice } from "@andy/contracts";
import {
  DomainError,
  aliasEvalView,
  aliasesOf,
  formatModelPrice,
  provisionalModels,
} from "@andy/domain";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Run, ToolDeps } from "./tool-deps";

/**
 * The model catalog (AI-477), the same reads and rule as `GET /api/models/catalog`, its price
 * confirm and Settings → Models (AI-40 parity). Prices waiting for Andy also show in the Inbox.
 */
export function registerModelTools(server: McpServer, deps: ToolDeps, run: Run): void {
  const catalog = deps.modelCatalog;
  if (!catalog) return;

  server.registerTool(
    "get_model_catalog",
    {
      description:
        "The model catalog: which model each alias (opus, sonnet, haiku, fable) names now, every priced model with its API list price (USD per million tokens: input, output, cache read, cache write) and the aliases naming it, and `toConfirm`: models whose price was copied from the model they replaced and waits for Andy (confirm with confirm_model_price). Once a week the model refresh moves an alias to its family's newest listed version on its own; a route naming a full model id stays pinned. Each `toConfirm` item's `eval` (AI-703): the task eval run the refresh started when that version took an alias, with `state` (not_started, running, stopped, finished, gone), `line` (the web item's sentence), `passRate`, `costPerPassedUsd` and `before` (the last finished run on the same models from before the move, or null); null when the move started no run. `checkedAt`: the last successful provider read. `updatedAt`: pass it to confirm_model_price.",
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      run(async () => {
        const read = await catalog.read();
        const c = read.catalog;
        const waiting = provisionalModels(c);
        const evalRuns = waiting.some((m) => m.eval?.runId) ? await recentEvalRuns(deps) : [];
        return {
          aliases: c.aliases,
          models: Object.values(c.models).map((m) => ({
            ...m,
            aliases: aliasesOf(c, m.id),
            shown: formatModelPrice(m.price),
          })),
          toConfirm: waiting.map((m) => ({
            id: m.id,
            price: m.price,
            copiedFrom: m.priceFrom,
            eval: aliasEvalView(m.eval, evalRuns.find((r) => r.id === m.eval?.runId) ?? null),
            why: `${m.id} is new; its price was copied from ${m.priceFrom ?? "the model it replaced"}. Check Anthropic's pricing page, then confirm or correct it.`,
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
        "Sets a catalog model's API list price as confirmed (USD per million tokens), clearing its 'price to confirm' item. Andy only. Saved against `ifUpdatedAt` from get_model_catalog: a change in between is refused (read again). Logged in the catalog's change log. Chat spend checks and run costs use the new price within a minute. Nothing spends money from this.",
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
        const saved = await catalog.confirmPrice(model, price, ifUpdatedAt, deps.actor);
        return { model: saved.catalog.models[model], updatedAt: saved.updatedAt };
      }),
  );
}

/** The recent eval runs for the price-confirm comparison; none when the caller can't read them. */
async function recentEvalRuns(deps: ToolDeps) {
  if (!deps.taskEvals) return [];
  try {
    return await deps.taskEvals.list(deps.actor);
  } catch (err) {
    if (err instanceof DomainError) return [];
    throw err;
  }
}
