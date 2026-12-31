import {
  CLAUDE_SUB_THRESHOLDS,
  DigestReader,
  DigestSummaryService,
  DispatchFactsReader,
  ProjectService,
  QuotaClearer,
  RoutingSettings,
  lowestThresholds,
  stopAllThresholds,
  projectMoved,
  subscriptionQuotaLevels,
} from "@andy/domain";
import { InMemoryAutopilotLog } from "@andy/contracts";
import { gitHubLimit } from "../github/call-meter";
import { BaselineProposer } from "../github/registration";
import { CriticalBlockersReader } from "../critical-blockers";
import type { TicketContext, evalsAndVerification } from "./tickets";

export type VerifyContext = TicketContext & ReturnType<typeof evalsAndVerification>;

/** Projects and their routing settings, the quota clearer, critical blockers and the digest. */
export function projectServices(c: VerifyContext) {
  const { deps, late, now, runs, host, wakeSoon, autopilotPass, globalSpendCaps } = c;
  // AI-113: a registered repo gets its baseline PR through the App (none without a code host).
  const baseline = host ? new BaselineProposer(host, deps.tracker, now) : null;
  // AI-239: routing settings; each save is logged when the change log is configured.
  const routing = deps.routing
    ? new RoutingSettings(deps.routing, deps.tracker, c.configChanges, now)
    : null;
  const projects = new ProjectService(
    deps.tracker,
    host,
    // AI-868: a settings save (builds turned on) may clear why a task couldn't start; Autopilot's
    // pass starts it once. The pass reads the project's own switch and never throws. AI-1083:
    // both run on the background queue, so the save answers once it is written.
    async (projectId) => {
      await wakeSoon(projectId);
      if (late.autopilotTasks) await autopilotPass(projectId);
    },
    now,
    c.configChanges,
    undefined,
    () => globalSpendCaps.caps(),
    baseline ? (project) => baseline.onProjectRegistered(project) : null,
    // AI-541: a new project saves global's routing defaults as its own, so setup needs no confirm.
    routing ? (project) => routing.saveDefaults(project.id, "created") : null,
  );
  // AI-1088: the baseline PRs run on the queue, so a create answers once the project is saved.
  projects.setFollowUpQueue(c.queue);
  const projectRoutings = async () =>
    Promise.all(
      (await deps.tracker.listProjects()).map(async ({ id, paused, buildEnabled }) => ({
        paused,
        buildEnabled,
        providers: (await runs.routingOf(id)).providers,
      })),
    );
  // AI-74: a clear wakes every project, as a settings change wakes one. AI-261: it clears at
  // the lowest claude-sub pause level any project's routing dispatches under. AI-1083: each
  // project's tick is queued, so the clear answers without waiting on every project's dispatch.
  const quota = new QuotaClearer(
    c.quotaStore,
    now,
    async () => {
      for (const p of await deps.tracker.listProjects()) await wakeSoon(p.id);
    },
    async () => lowestThresholds("claude-sub", await projectRoutings(), CLAUDE_SUB_THRESHOLDS),
  );
  // AI-901: blockers that stop all work, for the inbox, MCP, the digest and the at-once email.
  const stalls = deps.stalls ?? null;
  const criticalBlockers = new CriticalBlockersReader(
    deps.tracker,
    c.mergeHolds,
    // AI-1497: blocking all work only once every project that can start work is at its own level.
    {
      status: async () => {
        const at = stopAllThresholds("claude-sub", await projectRoutings());
        return at ? quota.status(at) : null;
      },
    },
    () => gitHubLimit.limitedUntil(),
    stalls && {
      listOpen: (projectId) => stalls.listOpen(projectId),
      moved: (projectId) =>
        projectMoved({ runs: deps.runs, prs: deps.prOutcomes ?? null }, projectId, now()),
    },
  );
  return { routing, projects, quota, criticalBlockers, ...digestServices(c) };
}

/** The daily digest's reader and its summary task (AI-323, ADR-0137). */
function digestServices({ deps, now, runs, tickets, mergeHolds, quotaStore, ...c }: VerifyContext) {
  // AI-717: one Autopilot log for every slice, so the daily cap and Undo see every action (tests,
  // local dev: in memory). AI-721: the digest lists its choices.
  const autopilotLog = deps.autopilotLog ?? new InMemoryAutopilotLog();
  const digest = new DigestReader(
    deps.tracker,
    deps.runs,
    quotaStore,
    now,
    tickets,
    mergeHolds,
    // AI-385: the handover's next-up dry run asks what the dispatcher asks, and starts nothing.
    new DispatchFactsReader(runs, deps.runs, quotaStore, now),
    c.milestones,
    autopilotLog,
    deps.stalls ?? null,
    runs,
  );
  // AI-323 (ADR-0137): Andy's first digest read after a day ends starts its summary task.
  const digestSummaries =
    deps.digestSummaries && deps.releaseNotes
      ? new DigestSummaryService({
          store: deps.digestSummaries,
          tracker: deps.tracker,
          releaseNotes: deps.releaseNotes,
          tickets,
          milestones: c.milestones,
          digest,
          starter: runs,
          quotaLevels: async (projectId) =>
            subscriptionQuotaLevels(quotaStore, await runs.routingOf(projectId), now()),
          now,
        })
      : null;
  return { autopilotLog, digest, digestSummaries };
}
