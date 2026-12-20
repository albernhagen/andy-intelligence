import type { LiveSignal, LiveSignalReaders, LiveSignals } from "../ports/live-signals";

export class InMemoryLiveSignals implements LiveSignals {
  private readers: LiveSignalReaders = {};
  private readonly signals = new Map<string, LiveSignal>();

  async publish(projectId: string): Promise<void> {
    const version = (this.signals.get(projectId)?.version ?? 0) + 1;
    this.signals.set(projectId, { version, readers: Object.keys(this.readers).sort() });
  }

  async get(projectId: string): Promise<LiveSignal | null> {
    return this.signals.get(projectId) ?? null;
  }

  async updateReaders(
    change: (current: LiveSignalReaders) => LiveSignalReaders | null,
  ): Promise<boolean> {
    const next = change(this.readers);
    if (!next) return false;
    this.readers = { ...next };
    const uids = Object.keys(next).sort();
    for (const [projectId, signal] of this.signals) {
      this.signals.set(projectId, { ...signal, readers: uids });
    }
    return true;
  }
}
