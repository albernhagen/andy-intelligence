/**
 * Fixed-window counter, per instance. Caps Firestore lookups that unauthenticated callers
 * can trigger (ADR-0028). With max 2 instances the cap is 2 × limit per window.
 */
export class FixedWindowLimiter {
  private windowStart = 0;
  private count = 0;
  private refused = 0;

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** True if the call is within the cap (and counts it). */
  tryTake(): boolean {
    const t = this.now();
    if (t - this.windowStart >= this.windowMs) {
      this.windowStart = t;
      this.count = 0;
      this.refused = 0;
    }
    if (this.count >= this.limit) {
      this.refused++;
      return false;
    }
    this.count++;
    return true;
  }

  /** True only for the first refusal in the current window: log that one, not every one. */
  firstRefusalInWindow(): boolean {
    return this.refused === 1;
  }
}

/**
 * One `FixedWindowLimiter` per key, at most `kept` keys: a new key drops the oldest one
 * (insertion order), so no other key's count is reset.
 */
export class KeyedWindowLimiter {
  private readonly byKey = new Map<string, FixedWindowLimiter>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly kept: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** True if the key's call is within its cap (and counts it). */
  tryTake(key: string): boolean {
    let own = this.byKey.get(key);
    if (!own) {
      const oldest = this.byKey.size >= this.kept ? this.byKey.keys().next() : null;
      if (oldest && !oldest.done) this.byKey.delete(oldest.value);
      own = new FixedWindowLimiter(this.limit, this.windowMs, this.now);
      this.byKey.set(key, own);
    }
    return own.tryTake();
  }
}
