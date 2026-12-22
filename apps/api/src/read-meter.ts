import { AsyncLocalStorage } from "node:async_hooks";
import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes, routePath } from "hono/route";

/**
 * Documents read, per request and per dispatch event (AI-315: Firestore reads still scale with
 * ticket activity). Each store the app reads through is wrapped by `meterReads` with its list of
 * read methods; each read adds the documents it returned (at least one: an empty query or a miss
 * still bills a read) to every meter open in its async context. A request logs one line with its
 * route, MCP tool and reads; a dispatch logs its own line too (its reads also count toward the
 * request that caused it). So the next usage alert can be answered from the logs: sum `reads` by
 * `route` or `tool`. Reads after the response is returned aren't counted (MCP answers in JSON, not
 * a stream, so its tools finish first). The meter does no work of its own before sign-in.
 */

interface Meter {
  reads: number;
  tool?: string;
  /** Set once the meter has reported: later reads in its context aren't counted in it. */
  closed?: boolean;
  /** A request meter's `METHOD /route`, set when it closes, naming its later reads' origin. */
  route?: string;
  /** AI-875: reads by collection, logged on a big request's line. */
  collections?: Map<string, number>;
  /** AI-917: who is running, for the GitHub call count: `METHOD /route`, `dispatch`, a webhook. */
  caller?: string;
  /** AI-1060: the project the work is for, for the GitHub call count per project and day. */
  project?: string;
}

/** A request reading at least this many documents names its top collections in its line. */
export const COLLECTION_DETAIL_MIN_READS = 100;
/** Collections named per line, the biggest first. */
const TOP_COLLECTIONS = 5;

function tally(map: Map<string, number>, key: string, docs: number): void {
  map.set(key, (map.get(key) ?? 0) + docs);
}

/** A big read's top collections for its line; null under `COLLECTION_DETAIL_MIN_READS`. */
function collectionsField(
  reads: number,
  map: Map<string, number> | undefined,
): Record<string, number> | null {
  return reads >= COLLECTION_DETAIL_MIN_READS ? topCollections(map) : null;
}

/** The biggest `TOP_COLLECTIONS` entries, as a plain object for the JSON line. */
function topCollections(map: Map<string, number> | undefined): Record<string, number> {
  return Object.fromEntries(
    [...(map ?? new Map<string, number>())].sort((a, b) => b[1] - a[1]).slice(0, TOP_COLLECTIONS),
  );
}

const open = new AsyncLocalStorage<Meter[]>();

/**
 * Counts `docs` read into every meter open here (AI-710: the Firestore SDK calls this for every
 * read, `countFirestoreReads` in `@andy/store`). A read with no open meter, or after its request
 * logged its line (work the response didn't wait for), goes to the background tally, logged once
 * a minute, so every billed read shows up in the log.
 */
export function addReads(docs: number, collection = "?"): void {
  const meters = open.getStore() ?? [];
  for (const m of meters) {
    if (m.closed) continue;
    m.reads += docs;
    m.collections ??= new Map();
    tally(m.collections, collection, docs);
  }
  const outer = meters[0];
  if (outer && !outer.closed) return;
  const origin = outer?.route ? `after ${outer.route}` : "background";
  const entry = background.get(origin) ?? { reads: 0, collections: new Map<string, number>() };
  entry.reads += docs;
  tally(entry.collections, collection, docs);
  background.set(origin, entry);
}

/** Reads no open request counted, by origin (and collection), since the last background line. */
const background = new Map<string, { reads: number; collections: Map<string, number> }>();

/** How often the background tally is logged and cleared. */
export const BACKGROUND_LOG_MS = 60_000;

/** Logs one line per origin with reads since the last call, and clears the tally. */
export function flushBackgroundReads(): void {
  for (const [origin, { reads, collections }] of background) {
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "background reads",
        component: "read-meter",
        route: origin,
        reads,
        ...(reads >= COLLECTION_DETAIL_MIN_READS
          ? { collections: topCollections(collections) }
          : {}),
      }),
    );
  }
  background.clear();
}

/** Logs the background tally every `BACKGROUND_LOG_MS`; the timer never keeps the process up. */
export function logBackgroundReads(): void {
  setInterval(flushBackgroundReads, BACKGROUND_LOG_MS).unref();
}

/** `target` with each call to one of `reads` counted into the open meters; others pass through. */
export function meterReads<T extends object>(target: T, reads: readonly (keyof T & string)[]): T {
  const counted = new Set<string | symbol>(reads);
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value: unknown = Reflect.get(t, prop, receiver);
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (!counted.has(prop)) return fn.bind(t);
      return async (...args: unknown[]) => {
        const result = await fn.apply(t, args);
        addReads(Math.max(1, Array.isArray(result) ? result.length : 1));
        return result;
      };
    },
  });
}

function withMeter<T>(meter: Meter, fn: () => Promise<T>): Promise<T> {
  return open.run([...(open.getStore() ?? []), meter], fn);
}

/** Runs `fn` with a meter of its own (nested inside any open one) and returns its reads. */
export async function measureReads<T>(
  fn: () => Promise<T>,
  /** AI-917: the caller name GitHub calls in `fn` are counted under. */
  caller?: string,
  /** AI-1060: the project GitHub calls in `fn` are counted for. */
  project?: string,
): Promise<{ value: T; reads: number; collections: Record<string, number> | null }> {
  const meter: Meter = { reads: 0, ...(caller ? { caller } : {}), ...(project ? { project } : {}) };
  try {
    const value = await withMeter(meter, fn);
    return {
      value,
      reads: meter.reads,
      collections: collectionsField(meter.reads, meter.collections),
    };
  } finally {
    meter.closed = true;
  }
}

/**
 * AI-917: runs `fn` under `caller` for the GitHub call count. Its reads still count toward the
 * meters around it; it logs nothing of its own.
 */
export function asCaller<T>(caller: string, fn: () => Promise<T>): Promise<T> {
  return withMeter({ reads: 0, caller: caller.slice(0, 120) }, fn);
}

/** Names the MCP tool the current request runs, for its log line. Called by the tool itself. */
export function noteTool(name: string): void {
  const request = open.getStore()?.[0];
  if (request) request.tool = name.slice(0, 100);
}

/**
 * AI-917: names the work running here for the GitHub call count, e.g. a webhook's event
 * (`webhook check_run.completed`). The innermost open meter takes it.
 */
export function noteCaller(name: string): void {
  const meter = open.getStore()?.at(-1);
  if (meter) meter.caller = name.slice(0, 120);
}

/**
 * AI-1060: names the project the work running here is for (a webhook's repo's project). The
 * innermost open meter takes it.
 */
export function noteProject(projectId: string): void {
  const meter = open.getStore()?.at(-1);
  if (meter) meter.project = projectId.slice(0, 40);
}

/**
 * AI-1060: the project the current work is for: the innermost meter that names one, also once a
 * request has answered (its later work is still for that project); null when none does.
 */
export function currentProject(): string | null {
  const meters = open.getStore() ?? [];
  for (let i = meters.length - 1; i >= 0; i--) {
    const project = meters[i]?.project;
    if (project) return project;
  }
  return null;
}

/** The project id in a project-scoped API path (`/api/projects/<id>/…`), else undefined. */
export function projectOfPath(path: string): string | undefined {
  return /^\/api\/projects\/([a-z][a-z0-9]{0,9})(?:\/|$)/.exec(path)?.[1];
}

/**
 * AI-917: who the current work is for: the innermost named caller (an MCP tool, a webhook event,
 * a dispatch), else the request's route; `after <route>` once the request has answered, else
 * `background`.
 */
export function currentCaller(): string {
  const meters = open.getStore() ?? [];
  const outer = meters[0];
  if (!outer) return "background";
  if (outer.closed) return `after ${outer.route ?? "?"}`;
  for (let i = meters.length - 1; i >= 0; i--) {
    const m = meters[i];
    if (!m || m.closed) continue;
    if (i === 0 && m.tool) return `mcp ${m.tool}`;
    if (m.caller) return m.caller;
  }
  return "request";
}

/**
 * The matched route's pattern (`/api/projects/:projectId/board`), not the raw path. The last
 * match that isn't a wildcard: middleware (`*`, `/api/*`) and the web app's fallback (`/*`,
 * registered after every route in `main.ts`) match too, and every line in production named the
 * fallback (AI-709).
 */
function routeOf(c: Context): string {
  const named = matchedRoutes(c)
    .map((r) => r.path)
    .filter((path) => !path.endsWith("*"));
  return named.at(-1) ?? routePath(c, -1);
}

/** One INFO line per request that read anything: method, route, MCP tool, status, reads. */
export function readMeterMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    // AI-917: the route names its GitHub calls (matched before the middleware runs).
    const meter: Meter = { reads: 0, caller: `${c.req.method} ${routeOf(c)}` };
    // AI-1060: a project route's GitHub calls count for its project.
    const project = projectOfPath(c.req.path);
    if (project) meter.project = project;
    await withMeter(meter, () => next());
    meter.closed = true;
    meter.route = `${c.req.method} ${routeOf(c)}`;
    if (meter.reads === 0) return;
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "request reads",
        component: "read-meter",
        method: c.req.method,
        route: routeOf(c),
        ...(meter.tool ? { tool: meter.tool } : {}),
        status: c.res.status,
        reads: meter.reads,
        ...(meter.reads >= COLLECTION_DETAIL_MIN_READS
          ? { collections: topCollections(meter.collections) }
          : {}),
      }),
    );
  };
}
