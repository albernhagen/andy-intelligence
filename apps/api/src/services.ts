import type { AppDeps } from "./app";
import { autopilotServices } from "./services/autopilot";
import { dispatchServices, mergeServices } from "./services/dispatch";
import { serviceFields } from "./services/fields";
import { docServices, planServices } from "./services/plan";
import { projectServices } from "./services/projects";
import { mergeReads } from "./services/readers";
import { projectReads, releaseServices } from "./services/releases";
import { configServices, reviewServices } from "./services/reviews";
import { runServices, taskResults, weeklyTasks } from "./services/runs";
import { spendServices } from "./services/spend";
import { sharedDeps, wrapStores } from "./services/stores";
import { evalsAndVerification, ticketServices } from "./services/tickets";
import { need, type Services } from "./services/types";

export { PLATFORM_PROJECT_ID, type RouteModule, type Services } from "./services/types";
export { ALL_PROJECTS_WRITES, METERED_READS, NOT_SHOWN_WRITES } from "./services/meter";

/**
 * Builds every service once per app, from the per-feature modules in `services/` (AI-1208).
 * Each `.add` line is one build phase: a function that takes what the phases above it built and
 * returns its own services. The lines are sorted in build order: a new phase goes on one line
 * right after the last phase whose services it reads, so the start-up order never changes for
 * the phases already here. A closure that calls a service built later reads it from `late`
 * (`LateServices` in `services/types.ts`), set where that service is built. `serviceFields`
 * (`services/fields.ts`) then picks the `Services` fields from the result.
 */
export function createServices(raw: AppDeps): Services {
  const c = new Phases(wrapStores(raw))
    .add((stores) => sharedDeps(stores.deps))
    .add(spendServices)
    .add(taskResults)
    .add(weeklyTasks)
    .add(runServices)
    .add(mergeServices)
    .add(dispatchServices)
    .add(ticketServices)
    .add(evalsAndVerification)
    .add(projectServices)
    .add(docServices)
    .add(planServices)
    .add(reviewServices)
    .add(configServices)
    .add(releaseServices)
    .add(projectReads)
    .add(autopilotServices)
    .add(mergeReads).built;
  const { late } = c;
  const built = serviceFields(c, () => need(late.services, "the services"));
  late.services = built;
  // AI-558: queue the next digest at start (deduped per time; never throws).
  void built.dailyDigest?.ensureScheduled();
  // AI-901: the blocker sweep queues itself every 15 minutes from here on.
  void built.criticalNotices?.ensureScheduled();
  return built;
}

/** What the build phases have built so far; `add` runs the next phase on it and adds its services. */
class Phases<T extends object> {
  constructor(readonly built: T) {}

  add<R extends object>(phase: (built: T) => R): Phases<T & R> {
    return new Phases({ ...this.built, ...phase(this.built) });
  }
}
