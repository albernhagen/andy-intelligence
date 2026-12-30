import type { ProviderKey, QuotaClear, QuotaDiscard, QuotaReading, QuotaWindow } from "../entities";
import { type QuotaStore, quotaClearId } from "../ports";

export class InMemoryQuotaStore implements QuotaStore {
  private readonly readings = new Map<string, QuotaReading>();
  private readonly clears = new Map<string, QuotaClear>();

  async save(readings: QuotaReading[]): Promise<void> {
    for (const r of readings) this.readings.set(`${r.provider}_${r.window}`, structuredClone(r));
  }

  async latest(provider: ProviderKey): Promise<QuotaReading[]> {
    return structuredClone([...this.readings.values()].filter((r) => r.provider === provider));
  }

  async discard(
    provider: ProviderKey,
    readings: { window: QuotaWindow; takenAt: string }[],
    by: QuotaDiscard,
  ): Promise<QuotaClear[]> {
    const made: QuotaClear[] = [];
    for (const { window, takenAt } of readings) {
      const stored = this.readings.get(`${provider}_${window}`);
      const id = quotaClearId(provider, window, takenAt);
      if (!stored || stored.takenAt !== takenAt || stored.discarded || this.clears.has(id)) {
        continue;
      }
      stored.discarded = { ...by };
      const clear: QuotaClear = {
        id,
        provider,
        window,
        usedPct: stored.usedPct,
        readingTakenAt: takenAt,
        by: by.by,
        at: by.at,
      };
      this.clears.set(id, clear);
      made.push(structuredClone(clear));
    }
    return made;
  }

  async clearsSince(provider: ProviderKey, since: string, limit: number): Promise<QuotaClear[]> {
    return structuredClone(
      [...this.clears.values()]
        .filter((c) => c.provider === provider && c.at >= since)
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, limit),
    );
  }
}
