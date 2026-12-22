import type { CodeHostCallDay, CodeHostCallDayStore } from "@andy/contracts";
import { GitHubApiLimit, type GitHubCall } from "@andy/github";
import { currentCaller, currentProject } from "../read-meter";

/**
 * GitHub calls per caller (AI-917). The App installation's 5,000 calls an hour ran out on Dec 6
 * and Dec 13, and nothing said who spent them. Every call the code host makes is counted here
 * under the work running it (`currentCaller`: a route, an MCP tool, a webhook event and step, a
 * dispatch, or background work), and once a minute one `github calls` line per caller gives its
 * calls, the top routes, the 304s (conditional reads, free), the calls refused while the limit
 * was used up, and the lowest `remaining` seen. Sum `calls` by `caller` to find the spender.
 */

/** The installation limit's state for this server: one per instance, shared by every caller. */
export const gitHubLimit = new GitHubApiLimit();

/**
 * Below this share of the hour's calls left, webhooks skip the work that the next event or sweep
 * redoes anyway (auto offers, PR summary cards, PR sweeps), keeping the rest for starts, merges
 * and the gate (AI-917).
 */
export const LOW_QUOTA_RESERVE = 0.1;

/** True while the App's installation has under `LOW_QUOTA_RESERVE` of its hourly calls left. */
export function gitHubQuotaLow(limit: GitHubApiLimit = gitHubLimit): boolean {
  if (limit.limitedUntil()) return true;
  const r = limit.remaining();
  return r !== null && r.remaining < r.limit * LOW_QUOTA_RESERVE;
}

/** How often the tally is logged and cleared. */
export const CALL_LOG_MS = 60_000;
/** Routes named per caller line, the busiest first. */
const TOP_ROUTES = 5;

interface Tally {
  calls: number;
  notModified: number;
  refused: number;
  failed: number;
  lowestRemaining: number | null;
  limit: number | null;
  routes: Map<string, number>;
}

const tallies = new Map<string, Tally>();

/**
 * AI-1060: calls per project (null: the platform) and UTC day not yet stored, keyed
 * `<project>|<day>`. Each flush adds them to the store, one write per project and day; a failed
 * write puts them back for the next flush.
 */
const pendingDays = new Map<string, CodeHostCallDay>();
let callDays: Pick<CodeHostCallDayStore, "add"> | null = null;
let storing = false;

/** Where the daily counts are stored (`main.ts`); null (tests, local) keeps none. */
export function storeCallDaysIn(store: Pick<CodeHostCallDayStore, "add"> | null): void {
  callDays = store;
  pendingDays.clear();
}

/**
 * Project and day entries held at once (ADR-0028). A project id comes from the request (path,
 * MCP argument), so past this cap new ones count under the platform: the map, and each flush's
 * writes, stay bounded however many ids callers name.
 */
export const MAX_PENDING_DAYS = 200;

function addPending(projectId: string | null, day: string, calls: number): void {
  let key = `${projectId ?? ""}|${day}`;
  if (!pendingDays.has(key) && projectId !== null && pendingDays.size >= MAX_PENDING_DAYS) {
    projectId = null;
    key = `|${day}`;
  }
  const entry = pendingDays.get(key) ?? { projectId, day, calls: 0 };
  entry.calls += calls;
  pendingDays.set(key, entry);
}

const dayOf = (t: Date) =>
  new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate())).toISOString();

/**
 * Adds the pending counts to the store (AI-1060). Never throws: a failed write is logged and its
 * counts wait for the next flush; the GitHub calls themselves never see it. One add at a time.
 */
export async function storeCallDays(): Promise<void> {
  if (!callDays || storing || pendingDays.size === 0) return;
  const batch = [...pendingDays.values()];
  pendingDays.clear();
  storing = true;
  try {
    await callDays.add(batch);
  } catch (err) {
    for (const c of batch) addPending(c.projectId, c.day, c.calls);
    console.log(
      JSON.stringify({
        severity: "ERROR",
        message: "github call days not stored; kept for the next flush",
        component: "github-calls",
        entries: batch.length,
        error: String(err),
      }),
    );
  } finally {
    storing = false;
  }
}

/** Counts one call under the caller running it now, and for its project's day (AI-1060). */
export function countGitHubCall(call: GitHubCall): void {
  if (callDays) addPending(currentProject(), dayOf(new Date()), 1);
  const caller = call.app ? `${currentCaller()} (app key)` : currentCaller();
  const t = tallies.get(caller) ?? {
    calls: 0,
    notModified: 0,
    refused: 0,
    failed: 0,
    lowestRemaining: null,
    limit: null,
    routes: new Map<string, number>(),
  };
  t.calls += 1;
  if (call.status === 304) t.notModified += 1;
  if (call.refused) t.refused += 1;
  else if (call.status === 0 || call.status >= 400) t.failed += 1;
  if (call.remaining !== null) {
    t.lowestRemaining = Math.min(t.lowestRemaining ?? call.remaining, call.remaining);
    t.limit = call.limit;
  }
  t.routes.set(call.route, (t.routes.get(call.route) ?? 0) + 1);
  tallies.set(caller, t);
}

/** Logs one line per caller with its calls since the last flush, the busiest first, and clears. */
export function flushGitHubCalls(): void {
  const lines = [...tallies].sort((a, b) => b[1].calls - a[1].calls);
  for (const [caller, t] of lines) {
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "github calls",
        component: "github-calls",
        caller,
        calls: t.calls,
        // 304s don't count against the limit (conditional reads).
        notModified: t.notModified,
        refused: t.refused,
        failed: t.failed,
        lowestRemaining: t.lowestRemaining,
        limit: t.limit,
        routes: Object.fromEntries([...t.routes].sort((a, b) => b[1] - a[1]).slice(0, TOP_ROUTES)),
      }),
    );
  }
  tallies.clear();
  void storeCallDays();
}

/** Logs the tally every `CALL_LOG_MS`; the timer never keeps the process up. */
export function logGitHubCalls(): void {
  setInterval(flushGitHubCalls, CALL_LOG_MS).unref();
}
