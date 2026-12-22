import type { LiveSignalSource, SignalVersions } from "@/lib/live";
import type { Scope } from "@/lib/scope";

/**
 * A change-signal source for e2e (AI-842), standing in for Firestore. Off unless a spec sets
 * `window.__liveSignalsOn` before the page loads, so every other check keeps today's polling.
 * `window.__bumpLiveSignal(projectId)` moves a project's version, as the API's signal writer
 * does on a change; `window.__failLiveSignals()` makes every listener fail, as a denial would.
 */
declare global {
  interface Window {
    __liveSignalsOn?: boolean;
    __bumpLiveSignal?: (projectId: string) => void;
    __failLiveSignals?: () => void;
    __liveSignalListeners?: () => number;
  }
}

type Handlers = Parameters<LiveSignalSource["listen"]>[1];

export function fakeLiveSignals(): LiveSignalSource | null {
  if (!window.__liveSignalsOn) return null;
  const versions = new Map<string, number>();
  const listeners = new Set<{ scope: Scope; handlers: Handlers }>();
  const send = ({ scope, handlers }: { scope: Scope; handlers: Handlers }) => {
    const snapshot: SignalVersions =
      scope.kind === "project"
        ? new Map([[scope.projectId, versions.get(scope.projectId) ?? 0]])
        : new Map(versions);
    handlers.versions(snapshot);
  };
  window.__bumpLiveSignal = (projectId) => {
    versions.set(projectId, (versions.get(projectId) ?? 0) + 1);
    listeners.forEach(send);
  };
  window.__failLiveSignals = () => {
    listeners.forEach((l) => l.handlers.lost(new Error("permission-denied")));
    listeners.clear();
  };
  window.__liveSignalListeners = () => listeners.size;
  return {
    listen(scope, handlers) {
      const listener = { scope, handlers };
      listeners.add(listener);
      setTimeout(() => listeners.has(listener) && send(listener), 0);
      return () => void listeners.delete(listener);
    },
  };
}
