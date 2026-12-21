import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "./api";
import { type Scope, scopeKey } from "./scope";

/**
 * Live updates (AI-9, ADR-0091; push by change signal, AI-842, ADR-0363). The one place that
 * decides how often a view refetches; views only call `useLivePoll`.
 *
 * - Hidden tab: no polling (TanStack pauses intervals while `document.hidden`) and no signal
 *   listener; focus refetches.
 * - Visible, signal listener connected: every live query refetches when a project in scope moves
 *   its signal, and polls only every 60 s as a safety net.
 * - Visible, no listener (connecting, failed or none): today's polling. Andy active or a run in
 *   flight: every 5 s, the floor (a slow view too while its data shows a run in flight, AI-536).
 *   No input for 5 min and nothing in flight: every 60 s; his next input refetches.
 * - API unreachable: doubles per failed poll round up to 60 s, and the shell shows "Updates delayed".
 */

/** The floor: no query polls faster, so a tab can never hammer the API. */
export const LIVE_POLL_MS = 5_000;
/** Idle and "slow" views; also the most the error backoff waits. */
export const IDLE_POLL_MS = 60_000;
/** No pointer, key or wheel input for this long means Andy isn't watching. */
export const IDLE_AFTER_MS = 5 * 60_000;

/** `live`: tickets, runs, questions (5 s target). `slow`: projects, quota (60 s). */
export type Pace = "live" | "slow";

export interface PollInput {
  pace: Pace;
  /** A run is queued or running in this query's data: stay at 5 s even when idle. */
  inFlight: boolean;
  idle: boolean;
  /** Consecutive polls that could not reach the API. */
  failures: number;
  /** The change-signal listener is connected: polling is only the safety net. */
  pushed?: boolean;
}

/** Milliseconds to the next poll, always between the floor and the backoff cap. */
export function pollInterval({ pace, inFlight, idle, failures, pushed }: PollInput): number {
  // AI-536: a run in flight makes even a slow view live, so a drafting strip updates as it ends.
  // AI-842: with the listener connected, a change arrives as a signal, so every view slows.
  const base = pushed || (!inFlight && (pace === "slow" || idle)) ? IDLE_POLL_MS : LIVE_POLL_MS;
  const backoff = LIVE_POLL_MS * 2 ** Math.max(0, failures);
  return Math.min(IDLE_POLL_MS, Math.max(LIVE_POLL_MS, base, backoff));
}

/** A failure that means updates are delayed: the API didn't answer, or answered 5xx. */
export const isUnreachable = (error: unknown) =>
  !(error instanceof ApiError) || error.status >= 500;

/**
 * Whether a polled view shows its query's error. A failed background poll keeps the last data on
 * screen (the shell's "Updates delayed" covers it); a first load that failed, or a 4xx, shows.
 */
export const showsError = (q: { error: unknown; data: unknown }) =>
  q.error != null && (q.data === undefined || !isUnreachable(q.error));

const INPUT_EVENTS = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;

/** Each project's signal version in one snapshot: project id to version. */
export type SignalVersions = ReadonlyMap<string, number>;

/**
 * Where change signals come from (AI-842): `liveSignals/{projectId}` in Firestore in the app
 * (`live-signals.ts`), a fake in e2e. `listen` returns the stop. `versions` gets every snapshot
 * read from the server; `lost` says the listener can't vouch for changes (an error, a denial, or
 * offline). After an error nothing more arrives; after going offline `versions` may resume.
 */
export interface LiveSignalSource {
  listen(
    scope: Scope,
    handlers: { versions: (v: SignalVersions) => void; lost: (error: unknown) => void },
  ): () => void;
}

/** No source: polling only. The app provides the Firestore one; unit tests provide none. */
export const LiveSignalSourceContext = createContext<LiveSignalSource | null>(null);

/** Per-QueryClient state: Andy's last input, consecutive unreachable polls, the listener. */
export class LiveUpdates {
  private lastInputAt: number;
  private failures = 0;
  private lastFailureAt: number | null = null;
  private pushed = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly queryClient: QueryClient,
    private readonly now: () => number = Date.now,
  ) {
    this.lastInputAt = now();
  }

  interval(pace: Pace, inFlight = false): number {
    return pollInterval({
      pace,
      inFlight,
      idle: this.isIdle(),
      failures: this.failures,
      pushed: this.pushed,
    });
  }

  /** Whether the change-signal listener is connected (polling is the 60 s safety net). */
  isPushed(): boolean {
    return this.pushed;
  }

  isIdle(): boolean {
    return this.now() - this.lastInputAt >= IDLE_AFTER_MS;
  }

  /** Back from idle, the live views on screen refetch at once instead of waiting up to 60 s. */
  noteInput(): void {
    const wasIdle = this.isIdle();
    this.lastInputAt = this.now();
    if (wasIdle && !this.pushed) this.refetchLive();
  }

  /**
   * The live views on screen refetch now. A refetch also recomputes each query's interval, so
   * this is how a change of pace takes effect at once instead of after the old interval.
   */
  private refetchLive(): void {
    void this.queryClient.refetchQueries(
      { type: "active", predicate: (q) => Boolean(q.meta?.live) },
      { cancelRefetch: false },
    );
  }

  /**
   * Listens to the change signals of the projects in `scope` while the tab is visible (AI-842);
   * returns the cleanup. The first snapshot is the baseline; a later one with a moved, new or dropped
   * version refetches the live views on screen through the API, as does connecting. A lost
   * listener falls back to 5 s polling at once (the refetch restarts each view's timer at 5 s);
   * it is tried again when the tab is next shown or the scope changes. Hidden, it stops.
   */
  watchSignals(source: LiveSignalSource, scope: Scope): () => void {
    let stop: (() => void) | null = null;
    const connect = () => {
      if (stop) return;
      let seen: SignalVersions | null = null;
      let ended = false;
      const end = source.listen(scope, {
        versions: (next) => {
          if (ended) return;
          const before = seen;
          // A project that left the snapshot (deleted, or the user no longer reads it) counts too.
          const moved =
            before !== null &&
            ([...next].some(([id, v]) => before.get(id) !== v) ||
              [...before.keys()].some((id) => !next.has(id)));
          seen = next;
          // Connecting refetches too: it puts the views' 5 s timers on 60 s now, and catches a
          // change made between their last poll and the first snapshot.
          const connected = !this.pushed;
          this.pushed = true;
          if (moved || connected) this.refetchLive();
        },
        lost: (error) => {
          if (ended) return;
          console.warn(`live updates: change signals lost for ${scopeKey(scope)}; polling`, error);
          // Always, even when not yet connected: views still on screen from the last scope may
          // hold a 60 s interval, and this refetch puts them back on 5 s.
          this.pushed = false;
          this.refetchLive();
        },
      });
      stop = () => {
        ended = true;
        end();
      };
    };
    const disconnect = () => {
      stop?.();
      stop = null;
      this.pushed = false;
    };
    const onVisibility = () => (document.visibilityState === "visible" ? connect() : disconnect());
    document.addEventListener("visibilitychange", onVisibility);
    if (document.visibilityState === "visible") connect();
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      disconnect();
    };
  }

  /** The tab became visible: TanStack's focus refetch already runs, so only mark Andy active. */
  noteVisible(): void {
    this.lastInputAt = this.now();
  }

  /**
   * Counts failed poll rounds, not failed queries: the views on a page fail together, so
   * failures within one floor interval of the last counted one are the same round.
   */
  noteResult(reached: boolean): void {
    if (reached) {
      if (this.failures === 0) return;
      this.failures = 0;
      this.lastFailureAt = null;
    } else {
      const now = this.now();
      if (this.lastFailureAt !== null && now - this.lastFailureAt < LIVE_POLL_MS) return;
      this.lastFailureAt = now;
      this.failures += 1;
      console.warn(`live updates: poll round failed (${this.failures} in a row)`);
    }
    this.listeners.forEach((l) => l());
  }

  delayed = (): boolean => this.failures > 0;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** Watches Andy's input and every live query's results; returns the cleanup. */
  start(): () => void {
    const onInput = () => this.noteInput();
    const onVisible = () => document.visibilityState === "visible" && this.noteVisible();
    INPUT_EVENTS.forEach((e) => window.addEventListener(e, onInput, { passive: true }));
    document.addEventListener("visibilitychange", onVisible);
    const unsubscribe = this.queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || !event.query.meta?.live) return;
      if (event.action.type === "success") this.noteResult(true);
      if (event.action.type === "error") this.noteResult(!isUnreachable(event.action.error));
    });
    return () => {
      INPUT_EVENTS.forEach((e) => window.removeEventListener(e, onInput));
      document.removeEventListener("visibilitychange", onVisible);
      unsubscribe();
    };
  }
}

const byClient = new WeakMap<QueryClient, LiveUpdates>();

export function liveUpdatesFor(queryClient: QueryClient): LiveUpdates {
  let live = byClient.get(queryClient);
  if (!live) byClient.set(queryClient, (live = new LiveUpdates(queryClient)));
  return live;
}

export function useLiveUpdates(): LiveUpdates {
  return liveUpdatesFor(useQueryClient());
}

/** Query options for a polled view; `inFlight` keeps it at 5 s while its data shows a run. */
export function useLivePoll<T>(pace: Pace, inFlight?: (data: T) => boolean) {
  const live = useLiveUpdates();
  return {
    meta: { live: true },
    refetchOnWindowFocus: true,
    refetchIntervalInBackground: false,
    // `unknown`, not `T`: a typed parameter here would override the query's own data type.
    refetchInterval: (q: { state: { data: unknown } }) =>
      live.interval(pace, q.state.data !== undefined && (inFlight?.(q.state.data as T) ?? false)),
  };
}

/**
 * Mounted once in the shell: starts the watchers, listens to the change signals of the projects
 * in `scope` when the app provides a source, and says whether updates are delayed.
 */
export function useLiveStatus(scope: Scope): { delayed: boolean } {
  const live = useLiveUpdates();
  const source = useContext(LiveSignalSourceContext);
  useEffect(() => live.start(), [live]);
  const key = scopeKey(scope);
  useEffect(
    () => (source ? live.watchSignals(source, scope) : undefined),
    // `scope` is a new object each render; its key says when it really changed.
    [live, source, key],
  );
  return { delayed: useSyncExternalStore(live.subscribe, live.delayed) };
}
