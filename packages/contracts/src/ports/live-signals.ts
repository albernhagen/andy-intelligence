// ── LiveSignals ──────────────────────────────────────────────────────────────
// One small signal per project that a signed-in browser may read directly (AI-841, ADR-0363):
// a version that moves with every change to the project, and the user ids allowed to read it.
// It never holds ticket or project data; a browser that sees the version move refetches through
// the API, which checks access as before.

/** Who may read the signals: user id to their lower-cased email (kept to prune removed ones). */
export type LiveSignalReaders = Readonly<Record<string, string>>;

/** One project's signal as stored: only these two fields. */
export interface LiveSignal {
  version: number;
  /** User ids, sorted. */
  readers: readonly string[];
}

export interface LiveSignals {
  /**
   * Moves the project's signal version by one and stamps the current readers on it. Reads one
   * document (the readers), writes one.
   */
  publish(projectId: string): Promise<void>;
  /** The project's signal, or null before its first publish. */
  get(projectId: string): Promise<LiveSignal | null>;
  /**
   * Changes the readers atomically: `change` gets the current ones and returns the new ones, or
   * null for no change. After a change, every signal (up to the adapter's cap, ADR-0028) gets the new
   * readers. True when the readers changed.
   */
  updateReaders(change: (current: LiveSignalReaders) => LiveSignalReaders | null): Promise<boolean>;
}
