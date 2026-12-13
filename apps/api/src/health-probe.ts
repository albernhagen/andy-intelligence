import { FetchHost, type HealthCheckResult, type HealthProbe } from "@andy/contracts";

/**
 * The deploy's health check (AI-768, ADR-0270): one plain `GET` of the deployed app's health path,
 * with no agent. The URL comes from a deploy workflow's report, so the request is kept narrow
 * (R-AI-768): `https` only, a DNS name (no IP literal, `localhost` or internal names, so it can't
 * reach the metadata server or a private address by name), no credentials or cookies, no redirects
 * followed, and no body read. At most `HEALTH_TRIES` tries of `HEALTH_TIMEOUT_MS` each, so the
 * deploy callback that waits on it answers well inside its client's 15-second limit. Only an
 * HTTP answer can fail the check: no answer (a cold start past the timeout, DNS, TLS, a dropped
 * connection) is "not checked", so a slow first start never sends a healthy deploy's tickets back.
 */
export const HEALTH_TRIES = 2;
export const HEALTH_TIMEOUT_MS = 4_000;
const HEALTH_PAUSE_MS = 1_000;

/** Answers that mean "no public health path here", not "the app is down" (ADR-0270). */
const NOT_A_HEALTH_ANSWER = new Set([401, 403, 404]);

/**
 * Why the URL isn't one the check may ask, or null when it may: the same host rule as the post-deploy
 * check's context (`FetchHost`: a public DNS name whose last label starts with a letter, so no IP
 * literal; no `localhost`, single label or internal suffix such as `.internal`), and no port.
 */
export function refusedHealthUrl(raw: string): string | null {
  if (!URL.canParse(raw)) return "not a URL";
  const url = new URL(raw);
  if (url.protocol !== "https:") return "not https";
  if (url.username || url.password) return "has credentials";
  if (url.port) return "on a port";
  if (!FetchHost.safeParse(url.hostname).success) return "not a public host name";
  return null;
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export class HttpHealthProbe implements HealthProbe {
  constructor(
    private readonly fetcher: Fetch = (input, init) => fetch(input, init),
    private readonly pause: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {}

  async check(url: string): Promise<HealthCheckResult> {
    const refused = refusedHealthUrl(url);
    if (refused) return { ok: null, detail: `not checked: the deployed URL is ${refused}` };
    let failed: string | null = null;
    let silent = "no answer";
    for (let attempt = 1; attempt <= HEALTH_TRIES; attempt++) {
      if (attempt > 1) await this.pause(HEALTH_PAUSE_MS);
      try {
        const res = await this.fetcher(url, {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          headers: { accept: "application/json, text/plain, */*" },
          signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
        });
        // Never read the body: its size and content are the deployed app's.
        await res.body?.cancel().catch(() => {});
        if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status };
        // The app answered, but not on a public health path (none, another path, sign-in or a
        // redirect to it): nothing was checked, and that is no reason to fail the deploy.
        if (NOT_A_HEALTH_ANSWER.has(res.status) || (res.status >= 300 && res.status < 400)) {
          return {
            ok: null,
            detail: `not checked: the app answered HTTP ${res.status}, so it has no public health path there`,
          };
        }
        failed = `HTTP ${res.status}`;
      } catch (err) {
        silent =
          err instanceof Error && err.name === "TimeoutError"
            ? `no answer within ${HEALTH_TIMEOUT_MS / 1000} s`
            : "the request failed (connection refused, DNS or TLS)";
      }
    }
    // An error answer on any try is the app speaking for itself; silence alone proves nothing.
    if (failed) return { ok: false, detail: `${failed} after ${HEALTH_TRIES} tries` };
    return { ok: null, detail: `not checked: ${silent} after ${HEALTH_TRIES} tries` };
  }
}
