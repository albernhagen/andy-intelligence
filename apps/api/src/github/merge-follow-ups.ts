import type { CodeHost } from "@andy/contracts";
import { projectForRepo, queuedSoon } from "@andy/domain";
import type { Services } from "../services";
import { ConnectedCodeHost, type GitHubConnection } from "./connection";
import { BASELINE_SOURCE } from "./registration";
import { MERGE_FOLLOW_UP_DEADLINE_MS, SettingsRollout, updateBranchSha } from "./settings-rollout";

/** What the webhook passes for a PR merged into a registered repo's default branch. */
interface MergedPr {
  repo: string;
  number: number;
  headRef: string;
  headSha: string;
  mergeSha: string;
  budgetMs: number;
}

type FollowUpServices = Pick<
  Services,
  "tracker" | "baselineConfigs" | "settingsRetry" | "taskEvals" | "now"
>;

/** The GitHub reads and writes the follow-ups use: the rollout's, and the open update PR list. */
type FollowUpHost = ConstructorParameters<typeof SettingsRollout>[0] &
  Pick<CodeHost, "listOpenPullRequests">;

/**
 * The webhook's `onDefaultBranchMerge` (AI-577, AI-882): the settings follow-up (the source's
 * ruleset change, or a managed repo's update PR), and the task eval run of a merged platform PR,
 * which becomes main's when it passed (`TaskEvalService.pullRequestMerged` checks the repo).
 * Both run; the webhook logs a failure of either. AI-1141: the source's ruleset check is queued
 * (it retries until it has read the PR's changed files, which the delivery's leftover time may
 * not allow). AI-1285: so is a managed repo's settings apply, as try 1 of the project's settings
 * retry. Each runs inline only when the queue is missing or refuses it.
 */
export function defaultBranchMergeFollowUps(
  s: FollowUpServices,
  connection: GitHubConnection,
  /** Test seam: the code host; the App's connection by default. */
  host: () => FollowUpHost = () => new ConnectedCodeHost(connection),
) {
  return (pr: MergedPr) => {
    const codeHost = host();
    const evals = s.taskEvals?.pullRequestMerged(
      pr.repo,
      pr.number,
      pr.headSha,
      s.now().toISOString(),
    );
    const rollout = new SettingsRollout(
      codeHost,
      s.tracker,
      Math.min(MERGE_FOLLOW_UP_DEADLINE_MS, pr.budgetMs),
      s.baselineConfigs,
      s.settingsRetry,
    );
    return Promise.all([
      evals,
      pr.repo.toLowerCase() === BASELINE_SOURCE.toLowerCase()
        ? sourceRuleset(s, rollout, pr)
        : updateMerge(s, codeHost, rollout, pr),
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

/**
 * AI-1285: a managed repo's merged update PR queues its project's settings apply (try 1), which
 * gets the queue delivery's time and retries a timeout. The queued apply skips a repo with an open
 * update PR (`BaselineSettingsService.retry`), so while another update PR is open in this repo the
 * merge's own apply runs now, as before. It also runs now, with the delivery's leftover time, when
 * the project or the open PRs can't be read or the queue is missing or refuses it. Never throws.
 */
async function updateMerge(
  s: Pick<Services, "tracker" | "settingsRetry" | "now">,
  host: Pick<CodeHost, "listOpenPullRequests">,
  rollout: SettingsRollout,
  pr: MergedPr,
) {
  if (!updateBranchSha(pr.headRef)) return null;
  let projectId: string | null;
  try {
    projectId = projectForRepo(await s.tracker.listProjects(), pr.repo)?.id ?? null;
    if (!projectId) return null;
    const open = await host.listOpenPullRequests(pr.repo, "baseline/update-");
    if (open === null || open.length > 0) return rollout.afterUpdateMerge(pr);
  } catch {
    return rollout.afterUpdateMerge(pr);
  }
  const queued = await queuedSoon(s.settingsRetry.queue, {
    kind: "settings_retry",
    projectId,
    attempt: 1,
    at: s.now().toISOString(),
  });
  return queued ? null : rollout.afterUpdateMerge(pr);
}
