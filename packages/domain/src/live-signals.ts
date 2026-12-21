import type { LiveSignalReaders, LiveSignals } from "@andy/contracts";

/**
 * Who may read the live signals (AI-841, ADR-0363). There is no per-project access list yet:
 * every allow-listed user reads every project (`ownerOnlyAccess`), so the readers are the
 * allow-listed users who have signed in, recorded on their first request to each instance.
 * Recording also drops readers whose email has left the allow-list, so a deploy that removes
 * one prunes it on the first sign-in after.
 */
export function nextReaders(
  current: LiveSignalReaders,
  uid: string,
  email: string,
  allowed: (email: string) => boolean,
): LiveSignalReaders | null {
  const next: Record<string, string> = {};
  for (const [id, e] of Object.entries(current)) if (allowed(e)) next[id] = e;
  if (allowed(email)) next[uid] = email.toLowerCase();
  const same =
    Object.keys(next).length === Object.keys(current).length &&
    Object.entries(next).every(([id, e]) => current[id] === e);
  return same ? null : next;
}

/** How long after a failed recording a user's requests skip the store (ADR-0028 cap). */
export const READER_RETRY_AFTER_MS = 60_000;

/**
 * Records each signed-in user once per instance. The maps hold at most one entry per
 * allow-listed user, since only they get past sign-in. Parallel requests from one user share
 * one store call. A failure is logged and the request goes on; that user's requests skip the
 * store until `READER_RETRY_AFTER_MS` has passed, then the next one tries again.
 */
export class LiveSignalReaderLog {
  private readonly recorded = new Set<string>();
  private readonly inFlight = new Map<string, Promise<void>>();
  private readonly failedAt = new Map<string, number>();

  constructor(
    private readonly signals: LiveSignals,
    private readonly allowed: (email: string) => boolean,
    private readonly now: () => number = Date.now,
  ) {}

  record(uid: string, email: string): Promise<void> {
    if (this.recorded.has(uid)) return Promise.resolve();
    const failed = this.failedAt.get(uid);
    if (failed !== undefined && this.now() - failed < READER_RETRY_AFTER_MS) {
      return Promise.resolve();
    }
    const pending = this.inFlight.get(uid);
    if (pending) return pending;
    const call = this.write(uid, email).finally(() => this.inFlight.delete(uid));
    this.inFlight.set(uid, call);
    return call;
  }

  private async write(uid: string, email: string): Promise<void> {
    try {
      await this.signals.updateReaders((current) => nextReaders(current, uid, email, this.allowed));
      this.recorded.add(uid);
      this.failedAt.delete(uid);
    } catch (err) {
      this.failedAt.set(uid, this.now());
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "live signal readers not recorded; retried after a minute",
          component: "live-signals",
          uid,
          error: String(err),
        }),
      );
    }
  }
}
