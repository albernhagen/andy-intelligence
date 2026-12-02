import Anthropic from "@anthropic-ai/sdk";
import { MODEL_CATALOG_MAX_LISTED } from "@andy/contracts";
import type { AliasMove, ModelCatalogService } from "@andy/domain";

/**
 * The weekly model refresh (AI-477), run by the model scout's scheduled call (Mondays 06:00 UTC).
 * Each configured provider's adapter lists its model ids; the catalog moves each alias to its
 * family's newest version (Andy 2026-12-02: automatically, the price provisional until he
 * confirms it). A provider that can't be read changes nothing and is reported.
 *
 * Only Anthropic today: `GET /v1/models` with the Claude API key, which lists ids, names and
 * limits but no prices. The list is untrusted data: only ids are kept, bounded in count and
 * shape (`claudeVersion` accepts only `claude-<family>-<major>[-<minor>]`), never logged whole.
 */

/** One provider's model list: its ids, or why it couldn't be read. Never throws. */
export interface ProviderModelLister {
  provider: "anthropic";
  list(): Promise<{ ok: true; ids: string[] } | { ok: false; error: string }>;
}

/** One list call may take this long (ADR-0028). */
export const PROVIDER_LIST_TIMEOUT_MS = 15_000;

function log(severity: "INFO" | "WARNING" | "ERROR", message: string, fields: object = {}) {
  console.log(JSON.stringify({ severity, message, component: "model-refresh", ...fields }));
}

/**
 * Anthropic's adapter: the Models API through the SDK, paged, at most MODEL_CATALOG_MAX_LISTED
 * ids. No key: not configured (reported, nothing changes). Free: listing models is not billed.
 */
export function anthropicModelLister(config: {
  readKey: () => Promise<string | null>;
  /** Test seam: builds the client. */
  client?: (apiKey: string) => Pick<Anthropic, "models">;
}): ProviderModelLister {
  const make =
    config.client ??
    ((apiKey: string) =>
      new Anthropic({ apiKey, maxRetries: 1, timeout: PROVIDER_LIST_TIMEOUT_MS }));
  return {
    provider: "anthropic",
    async list() {
      let key: string | null;
      try {
        key = (await config.readKey())?.trim() || null;
      } catch {
        return { ok: false, error: "the Claude API key could not be read" };
      }
      if (!key) return { ok: false, error: "no Claude API key is set" };
      try {
        const ids: string[] = [];
        for await (const model of make(key).models.list({ limit: 100 })) {
          if (typeof model.id === "string" && model.id.length <= 100) ids.push(model.id);
          if (ids.length >= MODEL_CATALOG_MAX_LISTED) break;
        }
        return { ok: true, ids };
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        return {
          ok: false,
          error:
            typeof status === "number"
              ? `the models list answered ${status}`
              : "the models list request failed",
        };
      }
    },
  };
}

export type ProviderRefresh =
  | { provider: string; outcome: "refreshed"; listed: number; moves: AliasMove[] }
  | { provider: string; outcome: "skipped"; reason: string };

/** Runs every provider's list through the catalog. Never throws: each provider reports. */
export async function refreshModelCatalog(
  catalog: Pick<ModelCatalogService, "refresh">,
  providers: readonly ProviderModelLister[],
): Promise<ProviderRefresh[]> {
  const results: ProviderRefresh[] = [];
  for (const p of providers) {
    const listed = await p.list();
    if (!listed.ok) {
      log("WARNING", "model refresh skipped a provider", {
        provider: p.provider,
        reason: listed.error,
      });
      results.push({ provider: p.provider, outcome: "skipped", reason: listed.error });
      continue;
    }
    try {
      const moves = await catalog.refresh(listed.ids);
      log("INFO", "model refresh done", {
        provider: p.provider,
        listed: listed.ids.length,
        moves: moves.map((m) => `${m.alias}: ${m.from} → ${m.to}`),
      });
      results.push({
        provider: p.provider,
        outcome: "refreshed",
        listed: listed.ids.length,
        moves,
      });
    } catch (err) {
      log("ERROR", "model refresh failed to save", { provider: p.provider, error: String(err) });
      results.push({
        provider: p.provider,
        outcome: "skipped",
        reason: "the catalog could not be saved",
      });
    }
  }
  return results;
}
