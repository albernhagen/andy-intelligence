import { queuedSoon } from "@andy/domain";
import type { Services } from "../services";
import { ConnectedCodeHost, type GitHubConnection } from "./connection";
import { BASELINE_SOURCE } from "./registration";
import { MERGE_FOLLOW_UP_DEADLINE_MS, SettingsRollout } from "./settings-rollout";

/** What the webhook passes for a PR merged into a registered repo's default branch. */
interface MergedPr {
  repo: string;
  number: number;
  headRef: string;
  headSha: string;
  mergeSha: string;
  budgetMs: number;
}

/**
 * The webhook's `onDefaultBranchMerge` (AI-577, AI-882): the settings follow-up (the source's
 * ruleset change, or a managed repo's update PR), and the task eval run of a merged platform PR,
 * which becomes main's when it passed (`TaskEvalService.pullRequestMerged` checks the repo).
 * Both run; the webhook logs a failure of either. AI-1141: the source's ruleset check is queued
 * (it retries until it has read the PR's changed files, which the delivery's leftover time may
 * not allow); it runs inline only when the queue is missing or refuses it.
 */
export function defaultBranchMergeFollowUps(
  s: Pick<Services, "tracker" | "baselineConfigs" | "settingsRetry" | "taskEvals" | "now">,
  connection: GitHubConnection,
) {
  return (pr: MergedPr) => {
    const evals = s.taskEvals?.pullRequestMerged(
      pr.repo,
      pr.number,
      pr.headSha,
      s.now().toISOString(),
    );
    const rollout = new SettingsRollout(
      new ConnectedCodeHost(connection),
      s.tracker,
      Math.min(MERGE_FOLLOW_UP_DEADLINE_MS, pr.budgetMs),
      s.baselineConfigs,
      s.settingsRetry,
    );
    return Promise.all([
      evals,
      pr.repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()
        ? sourceRuleset(s, rollout, pr)
        : rollout.afterUpdateMerge(pr),
    ]);
  };
}

/** Queues the source's ruleset check; runs it now when it can't be queued. Never throws. */
async function sourceRuleset(
  s: Pick<Services, "settingsRetry" | "now">,
  rollout: SettingsRollout,
  pr: MergedPr,
) {
  const queued = await queuedSoon(s.settingsRetry.queue, {
    kind: "source_ruleset",
    number: pr.number,
    mergeSha: pr.mergeSha,
    at: s.now().toISOString(),
  });
  return queued ? null : rollout.afterSourceMerge(pr);
}
