import {
  AdrNumbers,
  ApplyRecommended,
  DashboardReader,
  DashboardStageMoves,
  DispatchFactsReader,
  DoraReader,
  InFlightViewReader,
  MergeAll,
  MergeEvidenceReader,
  NeedsYouBatch,
  NeedsYouWeekly,
  PrOutcomes,
  PrWaitReader,
  TaskEvalCandidates,
  WaitingMergesReader,
  WorkReader,
  pullRequestRef,
} from "@andy/domain";
import { InMemoryStageMoveStore } from "@andy/contracts";
import { BaselineSettingsService } from "../github/baseline-settings";
import {
  BEFORE_MERGE_DEADLINE_MS,
  ROLLOUT_DEADLINE_MS,
  SettingsRollout,
} from "../github/settings-rollout";
import { baselineDeviationsAudience } from "../github/baseline-deviations";
import { systemReviewModelAudience } from "../github/system-review-model";
import { actionsTokenVerifier } from "../github/token";
import { SetupChecklistReader } from "../setup";
import { BaselineDriftService } from "../github/baseline-drift";
import { liveMainRed } from "../github/update-failures";
import { NextActionsReader } from "../next-actions";
import { RepoChoicesReader } from "../github/repo-choices";
import { SpendSettingsService } from "../spend";
import { ProjectLogoService } from "../project-logos";
import type { ReadsContext, autopilotServices } from "./autopilot";

export type AutopilotContext = ReadsContext & ReturnType<typeof autopilotServices>;

/**
 * The merge readers: PRs the merge mode leaves for Andy (AI-218), what each in-review PR waits on
 * (AI-549), and Do all on routine Needs-you groups (AI-925, ADR-0317).
 */
export function mergeReads(c: AutopilotContext) {
  const { deps, now, host, connection, tickets, merges, autopilot } = c;
  const waitingMerges = new WaitingMergesReader(
    deps.tracker,
    deps.runs,
    host,
    tickets,
    now,
    // AI-388: each listed PR's place in its repo's merge queue.
    c.mergeQueue,
    // AI-548: the merge card's checks, reviews, diff size and coverage.
    host ? new MergeEvidenceReader(host, deps.reviewFindings ?? null) : null,
  );
  // AI-549: session PRs judged by `merge_pr`'s verdict.
  const prWaits = new PrWaitReader(
    deps.tracker,
    deps.runs,
    connection ? (p, repo, n) => merges.judge(p, repo, n) : null,
    tickets,
    now,
  );
  const doAll = autopilot
    ? new NeedsYouBatch(
        deps.tracker,
        c.autopilotLog,
        c.configProposals,
        {
          routine: c.autopilotRoutine,
          tasks: c.autopilotTasks,
          autopilot,
          // AI-1053 (ADR-0488): questions' Take recommended, Andy's own answers with Undo.
          questions: new ApplyRecommended(deps.tracker, c.autopilotLog, c.service, now),
          // AI-979: Merge all, through the same reads and Merge call as the inbox's button.
          merges: new MergeAll({
            waiting: async (projectId) => (await waitingMerges.read(projectId ?? undefined)).merges,
            head: async (m) => {
              const ref = pullRequestRef(m.prUrl);
              if (!ref || !host) return null;
              const pr = await host.getPullRequest(ref.repo, ref.number);
              return pr && { sha: pr.headSha, branch: pr.headRef };
            },
            merge: (actor, m) => {
              const ref = pullRequestRef(m.prUrl);
              if (!ref) throw new Error("its PR link isn't a GitHub pull request");
              return merges.merge({ projectId: m.projectId, ...ref }, actor, {
                ownerApproval: true,
              });
            },
          }),
        },
        now,
      )
    : null;
  return { waitingMerges, prWaits, doAll };
}

export type MergeReadContext = AutopilotContext & ReturnType<typeof mergeReads>;

/** The Actions OIDC verifiers, one audience each; null without the GitHub App. */
export function tokenVerifiers({ github, connection }: MergeReadContext) {
  if (!github || !connection) {
    return {
      verifyActionsToken: null,
      verifyBaselineDeviationsToken: null,
      verifySystemReviewModelToken: null,
    };
  }
  return {
    verifyActionsToken: github.verifyActionsToken ?? actionsTokenVerifier(github.publicUrl),
    verifyBaselineDeviationsToken:
      github.verifyBaselineDeviationsToken ??
      actionsTokenVerifier(baselineDeviationsAudience(github.publicUrl)),
    verifySystemReviewModelToken:
      github.verifySystemReviewModelToken ??
      actionsTokenVerifier(systemReviewModelAudience(github.publicUrl)),
  };
}

/** Baseline drift and settings (AI-496, AI-694), and the source ruleset check (AI-1141). */
export function baselineReads({ deps, now, host, connection, ...c }: MergeReadContext) {
  const { baselineConfigs, settingsRetry } = c;
  return {
    setup: new SetupChecklistReader(deps.tracker, host),
    // AI-562: the Add project picker, shared by GET /api/github/repos and list_installed_repos.
    repoChoices: new RepoChoicesReader(deps.tracker, connection),
    // AI-496: baseline version and drift per repo, and the App's update PR.
    baselineDrift: new BaselineDriftService(
      deps.tracker,
      host,
      now,
      c.catchUps,
      baselineConfigs,
      // AI-694: an update PR's ruleset stops requiring checks its workflows dropped.
      host
        ? (repo, sha, recorded) =>
            new SettingsRollout(
              host,
              deps.tracker,
              BEFORE_MERGE_DEADLINE_MS,
              baselineConfigs,
              // AI-1409: a timeout or GitHub's limit queues a retry instead of Needs-you.
              settingsRetry,
            ).beforeUpdateMerge({ repo, sha, recorded })
        : null,
      // AI-1059: an automatic update stopped by GitHub's limit or a red main is retried once.
      {
        retry: settingsRetry,
        mainRed: async (repo) => liveMainRed(await c.mergeQueues.get(repo), now()),
      },
    ),
    // AI-694: Apply settings retries the after-merge apply, with a web request's time.
    baselineSettings: new BaselineSettingsService(
      deps.tracker,
      host,
      host
        ? new SettingsRollout(
            host,
            deps.tracker,
            ROLLOUT_DEADLINE_MS,
            baselineConfigs,
            settingsRetry,
          )
        : null,
    ),
    sourceRuleset: host
      ? (pr: { number: number; mergeSha: string }) =>
          new SettingsRollout(host, deps.tracker).finishSourceMerge(pr)
      : null,
  };
}

/** The inbox, board, dashboard and spend readers routes and MCP tools share. */
export function boardReads(c: MergeReadContext) {
  const { deps, now, host, board, tickets, runs, readCache } = c;
  return {
    prOutcomes:
      host && deps.prOutcomes
        ? new PrOutcomes(deps.prOutcomes, host, (projectId, at) =>
            c.dashboardDays.markDay(projectId, at),
          )
        : null,
    evalCandidates:
      host && deps.taskEvals
        ? new TaskEvalCandidates(deps.taskEvals, deps.runs, c.synced.tracker, host, now)
        : null,
    // AI-445: the What's next card and MCP `next_actions` share this reader.
    nextActions: new NextActionsReader(
      deps.tracker,
      board,
      c.brief,
      c.onboarding,
      c.roadmap,
      c.mergeHolds,
      // AI-539: the needs-you action counts what the inbox counts.
      {
        service: c.service,
        breakdowns: c.breakdowns,
        planChanges: c.planChanges,
        alertCounts: c.inboxAlerts.readOnly,
        waitingMerges: c.waitingMerges,
        configProposals: c.configProposals,
        systemReviewAlerts: c.systemReviewAlerts,
        criticalBlockers: c.criticalBlockers,
        tracker: deps.tracker,
      },
      readCache,
    ),
    spend: new SpendSettingsService(
      c.projects,
      async (id) => (await deps.tracker.getProject(id))?.spendCaps ?? null,
      deps.spendLedger ?? null,
      now,
      c.globalSpendCaps,
    ),
    // AI-198, AI-193: each project's board through the same read cache as board polls.
    work: new WorkReader(deps.tracker, board),
    // AI-393: project logos; absent without a logo store (routes and tools both).
    logos: deps.projectLogos ? new ProjectLogoService(deps.tracker, deps.projectLogos, now) : null,
    // AI-864: the weekly Needs-you report, for the digest email and MCP `digest`.
    needsYouWeekly: new NeedsYouWeekly(deps.tracker, c.autopilotLog, now),
    // AI-902: Board → In flight and MCP `list_in_flight`: tasks, in-review PRs and the queue.
    inFlightView: new InFlightViewReader(
      deps.tracker,
      deps.runs,
      runs,
      c.prWaits,
      new DispatchFactsReader(runs, deps.runs, c.quotaStore, now),
      c.milestones,
      tickets,
      now,
    ),
    // AI-384: MCP `reserve_adr_number`, on the same counter and ADR-folder read as build runs.
    adrNumbers: new AdrNumbers(deps.tracker, host, now),
    // AI-295: one reader each for the Dashboards routes and MCP `dashboard`.
    dashboard: new DashboardReader(
      deps.tracker,
      c.dashboardDays,
      new DashboardStageMoves(deps.tracker, deps.stageMoves ?? new InMemoryStageMoveStore()),
      tickets,
      {
        cache: readCache ?? undefined,
        calls: c.notified.codeHostCallDays ?? null,
        // AI-942: the factory trend's improvements, from the stored change records.
        changeRecords: deps.changeRecords ?? null,
        // AI-1258: the scorer pass rates, from the grades on the window's ended agent tasks.
        runs: deps.runs,
        // AI-1064: each project's last merge and idle reason, from runs and stored PR outcomes.
        activity: deps.prOutcomes
          ? {
              runs: deps.runs,
              prs: deps.prOutcomes,
              ...(deps.stalls ? { stalls: deps.stalls } : {}),
            }
          : undefined,
      },
    ),
    dora: new DoraReader(deps.tracker, deps.deployments ?? null, now, readCache),
  };
}
