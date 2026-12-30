import {
  CriticalNotices,
  criticalNotices,
  DailyDigest,
  autopilotDigest,
  needsYouWeekOnMonday,
  whatChangedOf,
} from "@andy/domain";
import { RELEASE_NOTE_LIST_MAX, DIGEST_TIME_ZONE } from "@andy/contracts";
import type { AppDeps } from "../app";
import { readDigestItems, type DigestSources } from "../notify-digest";
import { decisionsOf, readWaiting } from "../waiting-counts";
import { needsYouPushes } from "./stores";
import type { Services } from "./types";

/**
 * The at-once blocker email on the email adapter (AI-901); null while email is not configured.
 * AI-1368: with push configured, each new blocker row that is not a ticket also pushes at once.
 */
export function criticalEmail(
  email: AppDeps["email"],
  now: () => Date,
  services: () => Services,
  push: AppDeps["push"] = undefined,
): CriticalNotices | null {
  if (!email) return null;
  return new CriticalNotices({
    ledger: email.ledger,
    notifier: email.notifier,
    push: needsYouPushes(push),
    queue: email.flushQueue,
    appUrl: email.appUrl,
    now: email.now ?? now,
    read: async () => {
      const s = services();
      const [inbox, merges, projects] = await Promise.all([
        s.service.needsYou(),
        s.waitingMerges ? s.waitingMerges.read() : { merges: [] },
        s.tracker.listProjects(),
      ]);
      // The owner's email: every project's blockers.
      const { rows, partial } = await s.criticalBlockers.readWithStatus(
        () => Promise.resolve(true),
        merges.merges,
      );
      const notices = criticalNotices({
        inbox,
        merges: merges.merges,
        blockers: rows,
        projects,
        appUrl: email.appUrl,
      });
      return { notices, partial };
    },
  });
}

/** The daily digest on the email adapter; null while email is not configured (AI-558). */
export function digestEmail(
  email: AppDeps["email"],
  now: () => Date,
  services: () => Services,
): DailyDigest | null {
  if (!email) return null;
  return new DailyDigest({
    ledger: email.ledger,
    notifier: email.notifier,
    queue: email.flushQueue,
    appUrl: email.appUrl,
    now: email.now ?? now,
    read: () => readDigestItems(digestSources(services(), email.now ?? now), email.appUrl),
    // AI-1052: the email leads with the inbox's ranked decisions, read as the owner's inbox.
    decisions: () => digestDecisions(services()),
    // AI-593: a sent digest's weekly summaries aren't named again.
    sent: async (items) => {
      const summaries = services().systemReviewSummaries;
      if (!summaries) return;
      const at = (email.now ?? now)().toISOString();
      for (const i of items) {
        if (i.summary) await summaries.markDigested(i.summary.projectId, i.summary.week, at);
      }
    },
  });
}

/**
 * The owner's inbox decisions (AI-1052), from the readers `list_needs_me` uses; alerts read only
 * (no bump starts; AI-518). Every project: the digest goes to the owner.
 */
async function digestDecisions(s: Services) {
  const waiting = await readWaiting(
    {
      service: s.service,
      breakdowns: s.breakdowns,
      planChanges: s.planChanges,
      alertCounts: s.dependencyAlertsReadOnly,
      waitingMerges: s.waitingMerges,
      configProposals: s.configProposals,
      systemReviewAlerts: s.systemReviewAlerts,
      criticalBlockers: s.criticalBlockers,
      roadmap: s.roadmap,
      tracker: s.tracker,
    },
    "andy",
    () => Promise.resolve(true),
  );
  return decisionsOf(waiting);
}

/** The digest's sources: the inbox's readers, alerts read only (no bump starts; AI-518). */
function digestSources(s: Services, now: () => Date = s.now): DigestSources {
  const changesOf = async (projectId: string, days: number) => {
    const notes = s.deps.releaseNotes;
    if (!notes) return whatChangedOf([]);
    const to = s.now();
    const from = new Date(to.getTime() - days * 86_400_000);
    return whatChangedOf(
      await notes.listForProject(projectId, {
        since: from.toISOString(),
        until: to.toISOString(),
        limit: RELEASE_NOTE_LIST_MAX,
      }),
    );
  };
  return {
    tracker: s.tracker,
    needsYou: () => s.service.needsYou(),
    breakdowns: async () => (s.breakdowns ? s.breakdowns.waiting() : []),
    merges: async () => (s.waitingMerges ? s.waitingMerges.read() : { merges: [] }),
    alerts: () => s.dependencyAlertsReadOnly.read(),
    // AI-901: the owner's digest: every project's blockers.
    blockers: (merges) => s.criticalBlockers.read(() => Promise.resolve(true), merges),
    // AI-591: every project's review rows (the digest goes to the owner).
    systemReviews: async () => (s.systemReviewAlerts ? s.systemReviewAlerts.read() : []),
    // AI-593: summaries no sent digest has named yet; marked once a digest naming them is sent.
    summaries: async () => (s.systemReviewSummaries ? s.systemReviewSummaries.undigested() : []),
    // AI-784: the week's product and tech changes, from release notes (one capped read).
    weekChanges: (projectId) => changesOf(projectId, 7),
    // AI-794: the 24 hours before this run, for every project's own What changed item.
    dayChanges: (projectId) => changesOf(projectId, 1),
    // AI-721: each project's Autopilot choices in the last 24 hours, with their Undo.
    autopilot: async (projectId) => {
      const to = s.now();
      const from = new Date(to.getTime() - 86_400_000);
      const state = await s.autopilotLog.get(projectId);
      return autopilotDigest(projectId, state?.actions ?? [], { from, to });
    },
    // AI-864: each project's weekly Needs-you report, on Mondays (the digest's time zone) only.
    needsYouWeek: needsYouWeekOnMonday(s.needsYouWeekly, now, DIGEST_TIME_ZONE),
  };
}
