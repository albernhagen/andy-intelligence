import {
  BumpingAlerts,
  BaselineConfigService,
  CatchUps,
  ConfigRevert,
  CostEstimates,
  DependencyAlertsReader,
  DependencyBumps,
  ReleaseReader,
  ReleaseService,
  RoadmapReader,
  WhatsNewReader,
} from "@andy/domain";
import { InMemoryBaselineConfigStore } from "@andy/contracts";
import { gitHubLimit } from "../github/call-meter";
import type { SettingsRetry } from "../github/settings-retry";
import { BASELINE_REF, BASELINE_SOURCE } from "../github/registration";
import { CodeHostCatchUpSource } from "../catch-ups";
import { BUNDLED_BASELINE_CATALOG } from "../baseline-config";
import { OnboardingReader } from "../onboarding";
import type { ReviewContext, configServices } from "./reviews";

export type ConfigContext = ReviewContext & ReturnType<typeof configServices>;

/** What's new, releases with promote and rollback, baseline configs and settings reverts. */
export function releaseServices({ deps, now, host, connection, tickets, ...c }: ConfigContext) {
  // AI-159: the What's new read; absent without a release-note store (route and tool both).
  const whatsNew = deps.releaseNotes
    ? new WhatsNewReader(deps.tracker, deps.releaseNotes, tickets)
    : null;
  // AI-183: M6.9: releases; absent without a deployment or release-note store (route and tool
  // both). Before GitHub is connected, every compare answers "unknown", so nothing is cached.
  const releases =
    deps.deployments && deps.releaseNotes
      ? new ReleaseReader(
          deps.deployments,
          host ?? { listCommitsBetween: () => Promise.resolve(null) },
          deps.releaseNotes,
          deps.tracker,
          tickets,
          now,
        )
      : null;
  // AI-199: M6.12: promote and rollback; absent without a deployment or release-request store
  // (routes and tools both). The code host is read per call, so connecting GitHub later works.
  const releaseRequests =
    deps.deployments && deps.releaseRequests
      ? new ReleaseService({
          tracker: deps.tracker,
          deployments: deps.deployments,
          requests: deps.releaseRequests,
          codeHost: async () => (connection ? connection.codeHost() : null),
          queue: c.queue,
          now,
        })
      : null;
  // AI-275: a routing change in a project's log reverts through routing settings; AI-304: a
  // milestone change through the milestone service.
  // AI-586: the baseline settings screen and MCP; its changes revert from Settings changes.
  const baselineConfigs = deps.baselineConfigs ?? new InMemoryBaselineConfigStore();
  // AI-966: a settings apply GitHub's API limit stopped is retried after the reset, not flagged.
  const settingsRetry: SettingsRetry = {
    queue: c.queue,
    limitedUntil: () => gitHubLimit.limitedUntil(),
    now,
  };
  const baselineConfig = new BaselineConfigService(
    deps.tracker,
    baselineConfigs,
    BUNDLED_BASELINE_CATALOG,
    c.configChanges,
    now,
  );
  const configRevert = deps.configChanges
    ? new ConfigRevert(
        deps.tracker,
        c.projects,
        deps.configChanges,
        now,
        c.routing,
        c.milestoneService,
        baselineConfig,
      )
    : null;
  return {
    whatsNew,
    releases,
    releaseRequests,
    baselineConfigs,
    settingsRetry,
    baselineConfig,
    configRevert,
  };
}

export type ReleaseContext = ConfigContext & ReturnType<typeof releaseServices>;

/** Onboarding, the roadmap with its cost estimates, dependency alerts and platform catch-ups. */
export function projectReads({
  deps,
  now,
  host,
  connection,
  board,
  service,
  ...c
}: ReleaseContext) {
  const onboarding = new OnboardingReader(
    deps.tracker,
    deps.runs,
    host,
    async () => {
      const slug = (await connection?.get())?.slug;
      return slug ? `https://github.com/apps/${slug}/installations/new` : null;
    },
    now,
    deps.deployments ?? null,
    c.routing,
    deps.agentTokenSync?.ledger ?? null,
    async () => (await connection?.get())?.appId ?? null,
    c.reviewDispatches,
  );
  // AI-457: what unfinished tickets are likely to cost, from each project's cached board.
  const estimates = new CostEstimates(board, deps.tracker);
  const roadmap = new RoadmapReader(
    deps.tracker,
    board,
    c.milestones,
    estimates,
    // AI-536: runs in flight, waiting breakdowns and open questions for the workflow strips.
    { runs: deps.runs, breakdowns: deps.epicBreakdowns ?? null, tracker: deps.tracker },
  );
  // AI-498: open high and critical dependency alerts, read from the connected host and cached.
  const alertsReader = new DependencyAlertsReader(deps.tracker, host, now);
  // AI-518: each alert group's bump ticket, started on its own (deduped, capped) or by hand.
  const dependencyBumps = deps.dependencyBumps
    ? new DependencyBumps(alertsReader, deps.tracker, service, deps.dependencyBumps, now)
    : null;
  // AI-1460: Needs-you, its counts and the digest leave out alerts a moving bump already fixes.
  const bumping = deps.dependencyBumps
    ? new BumpingAlerts(deps.tracker, deps.dependencyBumps, now)
    : null;
  const inboxAlerts = {
    starting: bumping && dependencyBumps ? bumping.leftOutOf(dependencyBumps) : alertsReader,
    readOnly: bumping ? bumping.leftOutOf(alertsReader) : alertsReader,
  };
  // AI-522: platform catch-up tickets per managed project, opened on their own (once, capped) or by hand.
  const catchUps =
    deps.catchUps && host
      ? new CatchUps(
          new CodeHostCatchUpSource(host, BASELINE_SOURCE, BASELINE_REF, now),
          deps.tracker,
          service,
          deps.catchUps,
          BASELINE_SOURCE,
          now,
          c.baselineConfigs, // AI-587: skipped catch-ups never open a ticket
        )
      : null;
  return { onboarding, estimates, roadmap, inboxAlerts, dependencyBumps, catchUps };
}
