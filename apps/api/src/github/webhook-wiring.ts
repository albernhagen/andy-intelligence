import { PrSummaryCards } from "@andy/domain";
import { PLATFORM_REPO } from "@andy/github";
import type { Services } from "../services";
import { BaselineSettingsService } from "./baseline-settings";
import { gitHubCallBudget, gitHubQuotaLow } from "./call-meter";
import { ConnectedCodeHost } from "./connection";
import { defaultBranchMergeFollowUps } from "./merge-follow-ups";
import { NewProjectSetup } from "./new-project-setup";
import { SettingsRollout } from "./settings-rollout";
import { autoOffer, bounded, bumpCheck } from "./webhook-bounded";
import type { WebhookDeps } from "./webhook-deps";
import { leaseDeps } from "./webhook-leases";
import { reviewsOnPrs } from "./webhook-reviews";
import { evalRunsOnPrs } from "./webhook-task-evals";

// Split from webhooks.ts (AI-1399): the API's services wired into the receiver's dependencies.

/** The receiver's dependencies from the API's services, once GitHub is set up. */
export function webhookDeps(
  s: Services,
  connection: NonNullable<Services["connection"]>,
  github: NonNullable<Services["deps"]["github"]>,
): WebhookDeps {
  return {
    secret: async () => (await connection.get())?.webhookSecret ?? null,
    gitHubQuotaLow: () => gitHubQuotaLow(),
    gitHubCallBudget: () => gitHubCallBudget(),
    events: github.events,
    tracker: s.tracker,
    tickets: s.service,
    codeHost: new ConnectedCodeHost(connection),
    runs: s.deps.runs,
    onDefaultBranchMoved: async (projectId) => {
      const synced = await s.syncer.defaultBranchMoved(projectId);
      // AI-518: main moved, so the project's alert groups get their automatic bumps checked even
      // when no one has the inbox open. After the sync, bounded, and never throws.
      // AI-522: and platform manual updates: the source's main moving sweeps every managed project.
      // AI-718: and Autopilot's restarts. All run side by side, each waited on for at most 3 s.
      // AI-1529: a fix task that main's broken tests stopped, once this merge fixed them.
      await Promise.all([
        bounded("stopped fix check", s.fixer.mainMoved(projectId), projectId),
        s.dependencyBumps ? bumpCheck(s.dependencyBumps, projectId) : null,
        s.catchUps ? bounded("manual update check", s.catchUps.moved(projectId), projectId) : null,
        // AI-718: a commit on main may be what a failed task needed; Autopilot restarts it.
        s.autopilotTasks
          ? bounded(
              "autopilot restarts",
              s.autopilotTasks.pass(projectId, "main_commit"),
              projectId,
            )
          : null,
        // AI-741: once per project, a first fill drafts the sections with no text.
        s.firstFill ? bounded("first fill", s.firstFill.auto(projectId), projectId) : null,
      ]);
      return synced;
    },
    onPullRequestPushed: (...args) => s.syncer.prPushed(...args),
    ...evalRunsOnPrs(s.taskEvals, s.changeRecords),
    ...reviewsOnPrs(s.reviewDispatches, s.deps.tracker),
    onCheckCompleted: (...args) => s.fixer.checkCompleted(...args),
    // AI-1566: main's checks finished green: the PRs that waited for it take it in.
    onMainChecked: (projectId) =>
      bounded("fixes waiting for main", s.fixer.mainChecked(projectId), projectId),
    onFixSweep: (project) => s.fixer.maybeSweep(project),
    releaseNotes: s.deps.releaseNotes,
    rollOutSettings: (sha, tag) =>
      new SettingsRollout(
        new ConnectedCodeHost(connection),
        s.tracker,
        undefined,
        s.baselineConfigs,
        s.settingsRetry,
      ).rollOut(sha, tag),
    onBaselinePrMerged: (project, repo, headRef) =>
      new NewProjectSetup(new ConnectedCodeHost(connection), s.tracker, {
        appId: async () => (await connection.get())?.appId ?? null,
      }).baselineMerged(project, repo, headRef),
    onBaselineSourceMoved: () => s.baselineDrift.autoUpdate(),
    onDefaultBranchMerge: defaultBranchMergeFollowUps(s, connection),
    onUpdatePrClosed: ({ repo, budgetMs }) => {
      const host = new ConnectedCodeHost(connection);
      const rollout = new SettingsRollout(
        host,
        s.tracker,
        budgetMs,
        s.baselineConfigs,
        s.settingsRetry,
      );
      return new BaselineSettingsService(s.tracker, host, rollout).afterUpdateClosed(repo);
    },
    reviewFindings: s.deps.reviewFindings,
    ...autoOffer(s.merges),
    mergeQueue: s.mergeQueue,
    systemReviews: s.systemReviews,
    prOutcomes: s.prOutcomes,
    evalCandidates: s.evalCandidates,
    deployFixes: s.deployFixes,
    deployments: s.deps.deployments ?? null,
    verification: s.verification,
    unownedPrs: s.unownedPrs,
    ...leaseDeps(s),
    prCards: new PrSummaryCards({
      tracker: s.tracker,
      runs: s.deps.runs,
      milestones: s.deps.milestones ?? null,
      codeHost: new ConnectedCodeHost(connection),
      // PUBLIC_URL: the API and the web UI share the origin (as Needs-you email links).
      appUrl: github.publicUrl.replace(/\/+$/, ""),
      evals: s.deps.taskEvals ? { store: s.deps.taskEvals, repo: PLATFORM_REPO } : null,
    }),
    now: s.now,
  };
}
