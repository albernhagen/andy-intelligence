import { OpenPrPass, PullRequestGate, StallLadder, quotaBrakeReached } from "@andy/domain";
import { workflowChecks } from "./workflow-checks";
import { gitHubCallBudget, gitHubQuotaLow } from "./github/call-meter";
import { ConnectedCodeHost } from "./github/connection";
import type { Services } from "./services";

/**
 * The open PR pass (AI-981), built from the shared services: its own gate instance offers
 * agent PRs to the shared merge queue without judging the queue's entries (the webhook's gate
 * does that), session PRs go through `merge_pr`'s all-clean auto offer, and fixes and updates
 * from main through the shared fix and sync dispatchers. Null without GitHub. AI-1065: with the
 * stall store, the pass ends with the repair ladder on stalled PRs. AI-1062: on a low GitHub call
 * budget, low-priority projects wait first.
 */
export function openPrPass(s: Services): OpenPrPass | null {
  const merges = s.merges;
  if (!s.connection || !merges) return null;
  const host = new ConnectedCodeHost(s.connection);
  const gate = new PullRequestGate(
    host,
    s.tracker,
    s.deps.runs,
    s.service,
    s.now,
    s.deps.reviewFindings ?? null,
    s.mergeQueue,
    (projectId) => s.syncer.next(projectId),
    false,
  );
  gate.leases = s.fileLeases; // AI-1182: a PR only Andy merges holds no lease.
  gate.workflowChecks = workflowChecks(s.reviewDispatches); // AI-1434
  gate.wake = s.wakeSoon; // AI-1232: a freed lease lets a waiting Ready ticket start now.
  return new OpenPrPass({
    tracker: s.tracker,
    host,
    gate,
    offerSessionPr: (project, repo, n) => merges.autoOffer(project, repo, n),
    fixer: s.fixer,
    syncer: s.syncer,
    queue: s.mergeQueue, // AI-1566: main's re-run round
    ladder: s.deps.stalls
      ? new StallLadder({
          stalls: s.deps.stalls,
          tracker: s.tracker,
          runStore: s.deps.runs,
          host,
          fixer: s.fixer,
          freshBuilds: s.freshBuilds,
          leases: s.fileLeases,
          // AI-1502: no PR is closed for a rebuild the 90% stop on new builds would hold.
          buildsHeld: async (id) =>
            quotaBrakeReached(s.deps.quota ?? null, await s.runs.routingOf(id), s.now()),
          waitsOnMain: async (...args) => (await s.mainRed?.waitsOnMain(...args)) ?? false,
          now: s.now,
        })
      : null,
    gitHubLimited: () => gitHubQuotaLow(),
    callBudget: () => gitHubCallBudget(), // AI-1062
    now: s.now,
  });
}
