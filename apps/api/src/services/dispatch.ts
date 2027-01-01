import {
  AppPrTickets,
  autopilotPassSoon,
  dispatchSoon,
  DeployStartCheck,
  DeployFixes,
  MainCheckReruns,
  MainFixes,
  MainRedHold,
  MergeHoldReader,
  MergeQueueWithUpdateFixes,
  PlatformUpdateBugs,
  QueueUpdateFixes,
  UnownedPullRequests,
  VerifyingChecks,
  startNextAgentTask,
  wakeAfterRunEnd,
} from "@andy/domain";
import { InMemoryMergeQueueStore } from "@andy/contracts";
import { PullRequestMerger } from "../merge";
import { ReleaseMatcher } from "../merge-baseline";
import { refusedOverAlerts } from "../merge-deferral";
import { measureReads } from "../read-meter";
import { parseWorkflowYaml } from "../workflow-checks";
import { PLATFORM_PROJECT_ID } from "./types";
import type { WeeklyContext, runServices } from "./runs";

export type RunsContext = WeeklyContext & ReturnType<typeof runServices>;

/**
 * Merges: one queue per process over the shared store (AI-110, ADR-0150), so every merge into a
 * default branch (the gate's and merge_pr's) is serialised per repo across instances; and the
 * fixes a red main, a failed deploy or an unowned PR files.
 */
export function mergeServices(c: RunsContext) {
  const { deps, late, now, host, runs, syncer, fixer, connection } = c;
  const mergeQueues = deps.mergeQueues ?? new InMemoryMergeQueueStore();
  // AI-615: the ticket service is built later; the fixers read it when a fix is due.
  const tickets = () => late.service;
  const mergeQueue = host
    ? // AI-852: a PR whose checks fail after a queue update goes back to its agent (the fixer).
      new MergeQueueWithUpdateFixes(
        new QueueUpdateFixes(deps.tracker, deps.runs, host, fixer),
        mergeQueues,
        host,
        now,
        undefined,
        // AI-595: a red main's failed checks are re-run once before the queue holds.
        new MainCheckReruns(host, deps.tracker),
        // AI-615 (ADR-0225): a re-run that fails again files main's fix ticket and starts it.
        new MainFixes(host, deps.tracker, tickets, runs, now),
      )
    : null;
  // AI-1566: a PR that fails only what main fails too waits for main's fix, not one of its own.
  const mainRed = host
    ? new MainRedHold({ host, rounds: mergeQueues, tracker: deps.tracker, runs: deps.runs, now })
    : null;
  fixer.mainRed = mainRed;
  // AI-726 (ADR-0251): a failed deploy on main files its fix like a red main (shared cap).
  const deployFixes = host
    ? new DeployFixes(host, deps.tracker, tickets, runs, mergeQueues, now)
    : null;
  // AI-730 (ADR-0253): bots' and ticket-less sessions' PRs get a fix task or an owner ticket.
  // AI-1323: a red platform update PR files its bug in the platform's project, not a fix here.
  const unownedPrs = host
    ? new UnownedPullRequests(
        host,
        deps.tracker,
        tickets,
        runs,
        syncer,
        now,
      ).reportPlatformUpdatesWith(
        new PlatformUpdateBugs(deps.tracker, tickets, host, PLATFORM_PROJECT_ID, now),
      )
    : null;
  // AI-1310 (ADR-0631): every PR the App opens gets its own ticket, whose key starts its title.
  connection?.fileAppPrTicketsWith(new AppPrTickets(deps.tracker, tickets));
  // AI-220: MCP `merge_pr`, through the connected host with the gate's findings source.
  const merges = new PullRequestMerger(
    deps.tracker,
    host,
    deps.reviewFindings ?? null,
    now,
    mergeQueue,
  )
    .resolveConflictsWith(syncer) // AI-853: a queued conflict goes to one agent task before Andy.
    .readDeferralsFrom(deps.runs); // AI-1235: a build PR's review deferral counts as in the gate.
  // AI-1484: a merge refused over code scanning alerts goes to a fix task, as the gate's does.
  if (host) {
    merges.refused = refusedOverAlerts(deps.runs, deps.tracker, host, (project, check) =>
      fixer.checkCompleted(project, check),
    );
  }
  // AI-1432: the merge check says on a platform files update PR whether it matches the release.
  if (host) merges.releases = new ReleaseMatcher(host, deps.baselineConfigs ?? null, now);
  // AI-992 (ADR-0485): the unowned PR sweep offers clean unowned PRs to the merge queue.
  unownedPrs?.offerWith((project, repo, n) => merges.offer(project, repo, n));
  // AI-382: repos held while their default branch is red, for MCP `status`.
  const mergeHolds = new MergeHoldReader(mergeQueues);
  return { mergeQueues, mergeQueue, mainRed, deployFixes, unownedPrs, merges, mergeHolds };
}

export type MergeContext = RunsContext & ReturnType<typeof mergeServices>;

/**
 * The build queue's dispatch. The dispatchers start the next waiting run after each report or
 * watchdog end, ticket create, last answer, move to Ready and switch turned on: a build first
 * (ADR-0063, projects with autoBuild), else a refine (ADR-0054). Projects waiting on the global
 * cap go first, then builds start up to the caps (ADR-0079). `next` and `wakeGlobalCapWaiters`
 * never throw. When a run ends at the global cap, `wakeAfterRunEnd` offers the slot to other
 * projects in `dispatchOrder` (AI-91), syncs and refines too, until it's taken; the freeing
 * project goes last.
 */
export function dispatchServices({
  deps,
  late,
  now,
  queue,
  runs,
  refiner,
  builder,
  ...c
}: MergeContext) {
  const dispatchOnce = async (projectId: string, wakeWaiters: boolean) => {
    // AI-75 (ADR-0087): held gaps are asked first, as the question caps allow; no run needed.
    await refiner.askHeld(projectId);
    // AI-899 (ADR-0298): Andy's starts queued for a slot go first; never throws.
    const queued = await runs.startQueued(projectId);
    await c.syncer.next(projectId);
    // A fix that waited for a slot or for another run of its ticket (ADR-0178).
    await c.fixer.next(projectId);
    if (wakeWaiters) await builder.wakeGlobalCapWaiters(projectId);
    if (queued) return queued;
    // AI-1151: an urgent ticket's refine takes a free slot before any other ticket's build.
    return startNextAgentTask(projectId, { refiner, builder });
  };
  // AI-315: one line per dispatch event with the documents it read (also counted in its request).
  const dispatchNext = async (projectId: string, wakeWaiters = true) => {
    const { value, reads, collections } = await measureReads(
      () => dispatchOnce(projectId, wakeWaiters),
      "dispatch",
      projectId,
    );
    console.log(
      JSON.stringify({
        severity: "INFO",
        message: "dispatch reads",
        component: "read-meter",
        projectId,
        reads,
        ...(collections ? { collections } : {}),
      }),
    );
    return value;
  };
  // AI-1082, AI-1083: what a user's change uses to wake the build queue: queued, never inline.
  const wakeSoon = dispatchSoon(queue, dispatchNext, now);
  // AI-1083: Autopilot's pass after a user's save, queued; the inline fallback (no queue) reads
  // `late.autopilotTasks` (built later, AI-718) when it runs.
  const autopilotPass = autopilotPassSoon(
    queue,
    async (projectId) => late.autopilotTasks?.pass(projectId, null),
    now,
  );
  late.runEnded = async (projectId: string) => {
    // AI-188: a freed slot may let a waiting verification start; it never throws.
    if (late.verification) await late.verification.retryWaiting();
    // AI-718: no-change builds end, and a restart that failed again says why; never throws.
    if (late.autopilotTasks) await late.autopilotTasks.pass(projectId, null);
    await wakeAfterRunEnd({
      freedBy: projectId,
      listProjects: () => deps.tracker.listProjects(),
      now,
      globalActive: async () => (await runs.activeCounts(projectId)).global,
      globalCap: () => runs.globalCapFor(projectId),
      // One project's failure must not keep the slot from the projects after it.
      dispatch: (id, wakeWaiters) =>
        dispatchNext(id, wakeWaiters).then(
          () => undefined,
          (err: unknown) =>
            console.error(
              JSON.stringify({
                severity: "ERROR",
                message: "dispatch after a run ended failed",
                projectId: id,
                error: String(err),
              }),
            ),
        ),
    });
    // AI-515: an ended agent task is new evidence: sweep for repeated problems, after the freed
    // slot is handed on (capped and time-boxed; never throws).
    await late.configProposals?.autoSweep(projectId);
  };
  // AI-181: a ticket entering Verifying queues its 2-hour Needs-you check on the watchdog queue.
  // AI-719: a Verifying flag whose only action is a move to Done is Autopilot's to settle now.
  const verifying = new VerifyingChecks(
    deps.tracker,
    queue,
    now,
    async (projectId) => {
      if (late.autopilotTasks) await late.autopilotTasks.pass(projectId, null);
    },
    // AI-1012: a no-PR ticket in review with a task in flight is looked at again, not flagged.
    (projectId, ticketId) => runs.activeForTicket(projectId, ticketId),
  );
  // AI-1516: an own-workflow project's merge that started no deploy goes to Done.
  // It needs the recorded deploys (AI-1563): without them every ticket waits for the 2-hour check.
  if (c.host && deps.deployments) {
    const other = { deployments: deps.deployments, parseYaml: parseWorkflowYaml };
    verifying.checkDeployStartsWith(
      new DeployStartCheck(deps.tracker, c.host, () => late.service, now, other),
    );
  }
  return { dispatchNext, wakeSoon, autopilotPass, verifying };
}
