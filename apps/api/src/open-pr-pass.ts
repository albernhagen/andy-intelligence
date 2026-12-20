import { OpenPrPass, PullRequestGate } from "@andy/domain";
import { gitHubQuotaLow } from "./github/call-meter";
import { ConnectedCodeHost } from "./github/connection";
import type { Services } from "./services";

/**
 * The hourly open PR pass (AI-981), built from the shared services: its own gate instance offers
 * agent PRs to the shared merge queue without judging the queue's entries (the webhook's gate
 * does that), session PRs go through `merge_pr`'s all-clean auto offer, and fixes and updates
 * from main through the shared fix and sync dispatchers. Null without GitHub or the watchdog
 * queue that delivers the pass.
 */
export function openPrPass(s: Services): OpenPrPass | null {
  const queue = s.deps.watchdog?.queue ?? null;
  const merges = s.merges;
  if (!s.connection || !queue || !merges) return null;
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
  return new OpenPrPass({
    tracker: s.tracker,
    host,
    gate,
    offerSessionPr: (project, repo, n) => merges.autoOffer(project, repo, n),
    fixer: s.fixer,
    syncer: s.syncer,
    gitHubLimited: () => gitHubQuotaLow(),
    queue,
    now: s.now,
  });
}
