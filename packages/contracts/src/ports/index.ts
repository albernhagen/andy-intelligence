/**
 * Ports (ARCHITECTURE §6). Adapters implement these; the domain only sees these types.
 * WorkTracker, RunStore, WatchdogQueue, Executor, QuotaSource, OAuthGrantStore, CodeHost, CodeEventLog and
 * CodeHostConnectionStore have fakes + contract suites (see ../testing).
 * The rest are plain interfaces until a second adapter exists (ADR-0012).
 * Each port lives in its own sibling module (`work-tracker.ts`, `quota-store.ts`,
 * `oauth-grant-store.ts`, `evaluator.ts`, ...), re-exported through `exports.gen.ts`, so this
 * file only re-exports (AI-1397). A sibling imports another sibling directly, never this file,
 * so the folder has no import cycle.
 */
export * from "./exports.gen";
