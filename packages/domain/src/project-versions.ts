import type { LiveSignals, ProjectVersions, RunStore, WorkTracker } from "@andy/contracts";

/**
 * Change counters and the read cache behind them (AI-222: Firestore reads grow with project
 * size). Every write to a project's tickets, questions, history or agent tasks bumps its counter;
 * the board and the ticket list cache their result per counter value, so an unchanged poll reads
 * one document. Each instance (Cloud Run runs up to 2) has its own cache; the counter is shared,
 * so a write on one instance is seen by the other on its next poll.
 */

/**
 * The counter for every project together (AI-707: the inbox poll read 19 to 40 documents every
 * 5 s). Each project bump bumps it too, and so does a new project and each web write, so a view
 * over all projects (Needs-you) is cached per value and an unchanged poll reads one document.
 * Never a project's id: those are a key lowercased, letters and digits only.
 */
export const ALL_PROJECTS = "_all";

/**
 * Tracker writes, and how each names its project: the first argument, or the result's. `all`:
 * the write names no project yet (a new one), so only the all-projects counter moves.
 */
const TRACKER_WRITES = {
  createProject: "all",
  updateProject: "arg",
  createTicket: "arg",
  updateTicket: "arg",
  addComment: "arg",
  linkPullRequest: "arg",
  askQuestion: "arg",
  askQuestions: "arg",
  answerQuestion: "result",
  withdrawQuestion: "result",
  reopenQuestion: "result",
} as const satisfies Partial<Record<keyof WorkTracker, Source>>;

type Source = "arg" | "result" | "all";

const RUN_WRITES = { create: "result", update: "result" } as const satisfies Partial<
  Record<keyof RunStore, Source>
>;

/**
 * The tracker and run store with every write bumping its project's counter after it lands. A
 * failed bump is logged and the write stands: the cache's age cap bounds how stale it gets.
 */
export function bumpOnWrite(
  tracker: WorkTracker,
  runs: RunStore,
  versions: ProjectVersions,
): { tracker: WorkTracker; runs: RunStore } {
  return {
    tracker: withBumps(tracker, TRACKER_WRITES, versions),
    runs: withBumps(runs, RUN_WRITES, versions),
  };
}

function withBumps<T extends object>(
  target: T,
  writes: Partial<Record<string, Source>>,
  versions: ProjectVersions,
): T {
  return new Proxy(target, {
    get(t, prop, receiver) {
      const value: unknown = Reflect.get(t, prop, receiver);
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => Promise<unknown>;
      const from = typeof prop === "string" ? writes[prop] : undefined;
      if (!from) return fn.bind(t);
      return async (...args: unknown[]) => {
        const result = await fn.apply(t, args);
        if (from === "all") {
          await bumpLogged(versions, ALL_PROJECTS, String(prop));
          return result;
        }
        const projectId = from === "arg" ? args[0] : (result as { projectId?: unknown }).projectId;
        if (typeof projectId === "string") {
          // Both at once: a reader of either counter sees the write on its next poll.
          await Promise.all([
            bumpLogged(versions, projectId, String(prop)),
            bumpLogged(versions, ALL_PROJECTS, String(prop)),
          ]);
        }
        return result;
      };
    },
  });
}

/**
 * `store` with each of `writes` moving the all-projects counter after it lands (AI-708): for the
 * stores a cached all-projects view reads besides tickets and agent tasks (milestones, their
 * reviews, epic breakdowns, config changes), so the view's next poll loads fresh.
 */
export function bumpAllOnWrite<T extends object>(
  store: T,
  writes: readonly (keyof T & string)[],
  versions: ProjectVersions,
): T {
  const listed = new Set<string | symbol>(writes);
  return new Proxy(store, {
    get(t, prop, receiver) {
      const value: unknown = Reflect.get(t, prop, receiver);
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => Promise<unknown>;
      if (!listed.has(prop)) return fn.bind(t);
      return async (...args: unknown[]) => {
        const result = await fn.apply(t, args);
        await bumpLogged(versions, ALL_PROJECTS, String(prop));
        return result;
      };
    },
  });
}

/**
 * `versions` with each project bump also publishing that project's live signal (AI-841,
 * ADR-0363), once per bump, after the counter moved, so a browser listening to the signal
 * refetches. The all-projects counter has no signal. A failed publish is logged and the bump
 * stands: the browser's polling still sees the change.
 */
export function withLiveSignals(versions: ProjectVersions, signals: LiveSignals): ProjectVersions {
  return {
    get: (projectId) => versions.get(projectId),
    async bump(projectId) {
      await versions.bump(projectId);
      if (projectId === ALL_PROJECTS) return;
      try {
        await signals.publish(projectId);
      } catch (err) {
        console.error(
          JSON.stringify({
            severity: "ERROR",
            message: "live signal publish failed; browsers see the change on their next poll",
            component: "live-signals",
            projectId,
            error: String(err),
          }),
        );
      }
    },
  };
}

/** Longest a cached all-projects view is served with no change counted (AI-707, ADR-0028). */
const ALL_PROJECTS_VIEW_MAX_AGE_MS = 60_000;

/** Bumps one counter; a failure is logged, never thrown (the cache's age cap bounds the lag). */
export async function bumpLogged(versions: ProjectVersions, projectId: string, write: string) {
  try {
    await versions.bump(projectId);
  } catch (err) {
    console.error(
      JSON.stringify({
        severity: "ERROR",
        message: "project version bump failed; cached reads may lag until the next write",
        component: "project-versions",
        projectId,
        write,
        error: String(err),
      }),
    );
  }
}

/** Longest a cached view is served without a fresh read, even if no bump was seen (ADR-0028). */
export const PROJECT_CACHE_MAX_AGE_MS = 5 * 60_000;
/** Cached views kept per instance; the oldest goes first past it (ADR-0028). */
export const PROJECT_CACHE_MAX_ENTRIES = 200;

interface Entry {
  version: number;
  at: number;
  value: unknown;
}

/** A project's views by name (`board`, a ticket-list filter), each kept for one counter value. */
export class ProjectReadCache {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly versions: ProjectVersions,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The cached view while the project's counter is unchanged and the entry is young enough;
   * otherwise `load`'s result (given that counter), cached under the counter read before loading (a write during the
   * load bumps past it, so the next call loads again).
   */
  /**
   * A view over every project (the inbox, the all-projects roadmap, the config-change list),
   * kept for one value of the all-projects counter and a minute at most (AI-707, AI-708): an
   * unchanged poll reads that counter only. `view` names the caller too, so nobody is served
   * another's answer.
   */
  allProjects<T>(view: string, load: () => Promise<T>): Promise<T> {
    return this.get(ALL_PROJECTS, view, load, ALL_PROJECTS_VIEW_MAX_AGE_MS);
  }

  async get<T>(
    projectId: string,
    view: string,
    /** Given the version read, or nothing when that read failed (load without the cache). */
    load: (version?: number) => Promise<T>,
    /** Served this long at most without a fresh load; never past `PROJECT_CACHE_MAX_AGE_MS`. */
    maxAgeMs: number = PROJECT_CACHE_MAX_AGE_MS,
  ): Promise<T> {
    const maxAge = Math.min(maxAgeMs, PROJECT_CACHE_MAX_AGE_MS);
    const key = `${projectId}\u0000${view}`;
    let version: number;
    try {
      version = await this.versions.get(projectId);
    } catch (err) {
      // The view still loads, uncached, as it did before the cache (AI-222).
      console.error(
        JSON.stringify({
          severity: "ERROR",
          message: "project version read failed; loading without the cache",
          component: "project-versions",
          projectId,
          view,
          error: String(err),
        }),
      );
      return load();
    }
    const hit = this.entries.get(key);
    if (hit && hit.version === version && this.now() - hit.at < maxAge) {
      return hit.value as T;
    }
    const value = await load(version);
    this.entries.delete(key);
    this.entries.set(key, { version, at: this.now(), value });
    if (this.entries.size > PROJECT_CACHE_MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value!);
    }
    return value;
  }
}
