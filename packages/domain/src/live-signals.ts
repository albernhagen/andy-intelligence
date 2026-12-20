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

/**
 * Records each signed-in user once per instance. The set holds at most one entry per
 * allow-listed user, since only they get past sign-in. A failure is logged and the request goes
 * on; the next request tries again.
 */
export class LiveSignalReaderLog {
  private readonly recorded = new Set<string>();

  constructor(
    private readonly signals: LiveSignals,
    private readonly allowed: (email: string) => boolean,
  ) {}

  async record(uid: string, email: string): Promise<void> {
    if (this.recorded.has(uid)) return;
    try {
      await this.signals.updateReaders((current) => nextReaders(current, uid, email, this.allowed));
      this.recorded.add(uid);
    } catch (err) {
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "live signal readers not recorded; retried on the next request",
          component: "live-signals",
          uid,
          error: String(err),
        }),
      );
    }
  }
}
