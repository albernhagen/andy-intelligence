import Anthropic from "@anthropic-ai/sdk";
import type { Hono } from "hono";
import { MODEL_CATALOG_MAX_LISTED } from "@andy/contracts";
import type { AliasMove, ModelCatalogService, TaskEvalService } from "@andy/domain";
import type { AuthEnv } from "./auth";
import type { RouteModule } from "./services";
import { invokerTokenVerifier, type InvokerTokenVerifier } from "./watchdog";
import { weeklyEval } from "./weekly-eval";

/**
 * The weekly model refresh (AI-477): Cloud Scheduler calls `MODEL_REFRESH_PATH` (Mondays 06:00
 * UTC) with a Google OIDC token for its own service account (ADR-0273: its own job since the
 * model check that used to carry it was removed).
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

/**
 * AI-703: after a refresh moved aliases, one task eval run of the case set (ADR-0245), and its id
 * or why none started noted on each moved-to model for the price-confirm item. Never throws: the
 * moves are already saved, and a failed note is logged.
 */
export async function evalOnAliasMoves(
  taskEvals: Pick<TaskEvalService, "startOnAliasMoves">,
  catalog: Pick<ModelCatalogService, "noteEval">,
  moves: readonly AliasMove[],
): Promise<void> {
  if (moves.length === 0) return;
  let note: Awaited<ReturnType<typeof taskEvals.startOnAliasMoves>>;
  try {
    note = await taskEvals.startOnAliasMoves(moves);
  } catch (err) {
    log("ERROR", "model refresh couldn't start its task eval run", { error: String(err) });
    return;
  }
  if (!note) return;
  log("INFO", "model refresh started a task eval run", { runId: note.runId, note: note.note });
  try {
    await catalog.noteEval([...new Set(moves.map((m) => m.to))], note);
  } catch (err) {
    // The run still shows under Task evals with its trigger; only the item's line is lost.
    log("ERROR", "model refresh couldn't note its task eval run on the moved models", {
      runId: note.runId,
      error: String(err),
    });
  }
}

/** Runs every provider's list through the catalog. Never throws: each provider reports. */
export async function refreshModelCatalog(
  catalog: Pick<ModelCatalogService, "refresh">,
  providers: readonly ProviderModelLister[],
  /** AI-703: called once with every provider's moves, when there are any. */
  onMoves?: (moves: AliasMove[]) => Promise<void>,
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
  const moves = results.flatMap((r) => (r.outcome === "refreshed" ? r.moves : []));
  if (onMoves && moves.length > 0) await onMoves(moves);
  return results;
}

export const MODEL_REFRESH_PATH = "/jobs/model-refresh";
/** Verified calls per instance per hour: the scheduler calls once a week (ADR-0028). */
export const MODEL_REFRESH_CALLS_PER_HOUR = 6;

export interface ModelRefreshRouteDeps {
  refresh: () => Promise<ProviderRefresh[]>;
  verify: InvokerTokenVerifier;
  now?: () => Date;
}

/**
 * `POST MODEL_REFRESH_PATH`: checks the scheduler's OIDC token, then the hourly call cap, then runs
 * one refresh at a time per instance (an overlapping retry answers `busy`).
 */
export function registerModelRefresh(app: Hono<AuthEnv>, deps: ModelRefreshRouteDeps): void {
  const now = deps.now ?? (() => new Date());
  let hour = "";
  let calls = 0;
  let running = false;
  app.post(MODEL_REFRESH_PATH, async (c) => {
    const match = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "");
    try {
      if (!match?.[1]) throw new Error("no bearer token");
      await deps.verify(match[1]);
    } catch {
      log("WARNING", "model refresh token rejected");
      return c.json({ error: "unauthenticated" }, 401);
    }
    // After verification, so unauthenticated floods can't use up the cap.
    const thisHour = now().toISOString().slice(0, 13);
    if (thisHour !== hour) {
      hour = thisHour;
      calls = 0;
    }
    if (calls >= MODEL_REFRESH_CALLS_PER_HOUR) return c.json({ error: "rate limited" }, 429);
    calls += 1;
    if (running) return c.json({ outcome: "busy" as const }, 200);
    running = true;
    try {
      return c.json({ models: await deps.refresh() }, 200);
    } catch (err) {
      log("ERROR", "model refresh failed", { error: String(err) });
      return c.json({ error: "model refresh failed" }, 500);
    } finally {
      running = false;
    }
  });
}

/**
 * Listed in `public-routes.ts`: Cloud Scheduler presents a Google OIDC token for the refresh's
 * service account (audience = PUBLIC_URL). Absent unless `modelRefresh` and a provider are set.
 */
export const publicRoutes: RouteModule = (app, s) => {
  const job = s.deps.modelRefresh;
  const providers = s.deps.modelProviders ?? [];
  if (!job || providers.length === 0) return;
  registerModelRefresh(app, {
    refresh: async () => {
      const models = await refreshModelCatalog(s.modelCatalog, providers, async (moves) => {
        if (s.taskEvals) await evalOnAliasMoves(s.taskEvals, s.modelCatalog, moves);
      });
      // AI-1163: after the alias moves' run, if any (the weekly run then waits for the next check).
      if (s.taskEvals) await weeklyEval(s.taskEvals);
      return models;
    },
    verify: job.verifyInvokerToken ?? invokerTokenVerifier(job.publicUrl, job.invokerEmail),
    now: s.now,
  });
};
