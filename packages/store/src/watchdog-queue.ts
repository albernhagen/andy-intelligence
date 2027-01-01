import { CloudTasksClient } from "@google-cloud/tasks";
import { QueuedCheck, WatchdogCheck, queuedCheckKey, type WatchdogQueue } from "@andy/contracts";

/** gRPC ALREADY_EXISTS: a task with this name was created before (or recently deleted). */
const ALREADY_EXISTS = 6;

/** A project's platform settings applied again after GitHub's limit (apps/api `SETTINGS_RETRY_PATH`, AI-966). */
export const settingsRetryUrl = (publicUrl: string, projectId: string, attempt: number) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/settings-retry/${attempt}`;

/** A project's automatic platform files update tried once more (apps/api `UPDATE_RETRY_PATH`, AI-1059). */
export const updateRetryUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/update-retry`;

/** The source repo's ruleset check after a PR merged (apps/api `SOURCE_RULESET_PATH`, AI-1141). */
export const sourceRulesetUrl = (publicUrl: string, number: number, mergeSha: string) =>
  `${publicUrl}/github/source-ruleset/${number}/${encodeURIComponent(mergeSha)}`;

/** The control plane's watchdog endpoint for a run (apps/api `RUN_WATCHDOG_PATH`). */
export const watchdogUrl = (publicUrl: string, runId: string) =>
  `${publicUrl}/runs/${encodeURIComponent(runId)}/watchdog`;

/** Whether a run's agent job left GitHub's queue (apps/api `RUNNER_CHECK_PATH`, AI-1495). */
export const runnerCheckUrl = (publicUrl: string, runId: string) =>
  `${publicUrl}/runs/${encodeURIComponent(runId)}/runner-check`;

/** A ticket's Verifying check (apps/api `VERIFYING_CHECK_PATH`, AI-181). */
export const verifyingUrl = (publicUrl: string, projectId: string, ticketId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/verifying-check`;

/** A release request's run check (apps/api `RELEASE_CHECK_PATH`, AI-199). */
export const releaseCheckUrl = (publicUrl: string, projectId: string, requestId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/release-requests/${encodeURIComponent(requestId)}/check`;

/** The weekly system reviews' pass (apps/api `WEEKLY_REVIEWS_PASS_PATH`, AI-588). */
export const weeklyReviewsUrl = (publicUrl: string) => `${publicUrl}/system-reviews/weekly-pass`;

/** A project's build-queue tick after a user's change answered (apps/api `DISPATCH_CHECK_PATH`, AI-1082). */
export const dispatchCheckUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/dispatch`;

/** Every project's dispatch just after GitHub's API limit resets (apps/api `GITHUB_LIMIT_PATH`, AI-917). */
export const gitHubLimitUrl = (publicUrl: string) => `${publicUrl}/github/limit-reset`;

/** The hourly repair pass, which queues each project's repair (apps/api `REPAIR_PASS_PATH`, AI-1512). */
export const repairPassUrl = (publicUrl: string) => `${publicUrl}/repairs/hourly-pass`;

/** One project's hourly repair (apps/api `REPAIR_PROJECT_PATH`, AI-1512). */
export const repairProjectUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/repair`;

/** One project's open PR pass after a settings apply (apps/api `OPEN_PR_PROJECT_PATH`, AI-995). */
export const openPrProjectUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/open-pr-pass`;

/** A project's updates from main after a batch of merges (apps/api `MERGE_BATCH_PATH`, AI-1578). */
export const mergeBatchUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/merge-batch`;

/** An epic breakdown's Autopilot check at its grace end (apps/api `AUTOPILOT_DRAFT_CHECK_PATH`, AI-720). */
export const autopilotDraftUrl = (publicUrl: string, projectId: string, epicId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/epics/${encodeURIComponent(epicId)}/autopilot-check`;

/** An Autopilot pass after a failed dispatch (apps/api `AUTOPILOT_RETRY_CHECK_PATH`, AI-924). */
export const autopilotRetryUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/autopilot-retry`;

/** An approved epic breakdown's tickets, created in the background (apps/api `BREAKDOWN_APPROVE_PATH`, AI-894). */
export const breakdownApproveUrl = (publicUrl: string, projectId: string, epicId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/epics/${encodeURIComponent(epicId)}/approve-finish`;

/** An approved plan change's milestones, epics and first tickets (apps/api `PLAN_APPROVE_PATH`, AI-896). */
export const planApproveUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/plan-change/approve-finish`;

/** An accepted config change's PR (apps/api `CONFIG_ACCEPT_PATH`, AI-897). */
export const configAcceptUrl = (publicUrl: string, projectId: string, changeId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/config-changes/${encodeURIComponent(changeId)}/accept-finish`;

/** A new project's baseline PRs after the create answered (apps/api `BASELINE_PATH`, AI-1088). */
export const baselineUrl = (publicUrl: string, projectId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/baseline`;

/** A held accept's repair refine (apps/api `HELD_ACCEPT_PATH`, AI-1088). */
export const heldAcceptUrl = (publicUrl: string, projectId: string, ticketId: string) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/held-accept`;

/** A closed ticket's follow-ups (apps/api `TICKET_CLOSED_PATH`, AI-1088); `own` wakes its project too. */
export const ticketClosedUrl = (
  publicUrl: string,
  projectId: string,
  ticketId: string,
  wakeOwn: boolean,
) =>
  `${publicUrl}/projects/${encodeURIComponent(projectId)}/tickets/${encodeURIComponent(ticketId)}/closed/${wakeOwn ? "own" : "others"}`;

/** The one Cloud Tasks call this adapter makes; a test seam. */
export interface TaskCreator {
  createTask(request: {
    parent: string;
    task: {
      name: string;
      scheduleTime: { seconds: number };
      dispatchDeadline: { seconds: number };
      httpRequest: {
        url: string;
        httpMethod: "POST";
        oidcToken: { serviceAccountEmail: string; audience: string };
      };
    };
  }): Promise<unknown>;
}

export interface CloudTasksWatchdogQueueOptions {
  /** Full queue name: `projects/{p}/locations/{r}/queues/run-watchdog`. */
  queue: string;
  /** `PUBLIC_URL`: the task's target host and its OIDC token's audience (§9, ADR-0044). */
  publicUrl: string;
  /** The invoker service account whose OIDC token each delivery carries. */
  invokerEmail: string;
  client?: TaskCreator;
}

/**
 * WatchdogQueue on Cloud Tasks (ARCHITECTURE §7.1, §9). One named task per run (task ID =
 * run ID), so a second schedule for the run is rejected by Cloud Tasks and reads as
 * "duplicate". Each delivery is a POST to the watchdog endpoint with an OIDC token for the
 * invoker service account. The queue's rate, concurrency and retries are capped in Terraform.
 */
/** Each queued check kind's callback URL (a table, so a new kind is one line; AI-1083). */
const CHECK_URLS: {
  [K in QueuedCheck["kind"]]: (base: string, check: Extract<QueuedCheck, { kind: K }>) => string;
} = {
  verifying: (base, c) => verifyingUrl(base, c.projectId, c.ticketId),
  release: (base, c) => releaseCheckUrl(base, c.projectId, c.requestId),
  weekly_reviews: (base) => weeklyReviewsUrl(base),
  autopilot_draft: (base, c) => autopilotDraftUrl(base, c.projectId, c.epicId),
  autopilot_retry: (base, c) => autopilotRetryUrl(base, c.projectId),
  // AI-1083: a pass after a settings save runs the same route: one Autopilot pass.
  autopilot_pass: (base, c) => autopilotRetryUrl(base, c.projectId),
  dispatch: (base, c) => dispatchCheckUrl(base, c.projectId),
  baseline: (base, c) => baselineUrl(base, c.projectId),
  held_accept: (base, c) => heldAcceptUrl(base, c.projectId, c.ticketId),
  ticket_closed: (base, c) => ticketClosedUrl(base, c.projectId, c.ticketId, c.wakeOwn),
  github_limit: (base) => gitHubLimitUrl(base),
  repair_pass: (base) => repairPassUrl(base),
  repair_project: (base, c) => repairProjectUrl(base, c.projectId),
  open_pr_project: (base, c) => openPrProjectUrl(base, c.projectId),
  merge_batch: (base, c) => mergeBatchUrl(base, c.projectId),
  breakdown_approve: (base, c) => breakdownApproveUrl(base, c.projectId, c.epicId),
  plan_approve: (base, c) => planApproveUrl(base, c.projectId),
  config_accept: (base, c) => configAcceptUrl(base, c.projectId, c.changeId),
  settings_retry: (base, c) => settingsRetryUrl(base, c.projectId, c.attempt),
  update_retry: (base, c) => updateRetryUrl(base, c.projectId),
  runner: (base, c) => runnerCheckUrl(base, c.runId),
  run_deadline: (base, c) => watchdogUrl(base, c.runId),
  source_ruleset: (base, c) => sourceRulesetUrl(base, c.number, c.mergeSha),
};

export class CloudTasksWatchdogQueue implements WatchdogQueue {
  private readonly client: TaskCreator;

  constructor(private readonly options: CloudTasksWatchdogQueueOptions) {
    this.client = options.client ?? new CloudTasksClient();
  }

  async schedule(check: WatchdogCheck): Promise<"scheduled" | "duplicate"> {
    const { runId, at } = WatchdogCheck.parse(check);
    return this.create(runId, at, watchdogUrl(this.options.publicUrl, runId));
  }

  /**
   * Verifying checks (AI-181), release checks (AI-199) and the other queued checks: one named
   * task per key, on the same queue.
   */
  async scheduleCheck(check: QueuedCheck): Promise<"scheduled" | "duplicate"> {
    const parsed = QueuedCheck.parse(check);
    return this.create(queuedCheckKey(parsed), parsed.at, this.checkUrl(parsed));
  }

  private checkUrl(check: QueuedCheck): string {
    const url = CHECK_URLS[check.kind] as (base: string, c: QueuedCheck) => string;
    return url(this.options.publicUrl, check);
  }

  private async create(
    taskId: string,
    at: string,
    url: string,
  ): Promise<"scheduled" | "duplicate"> {
    try {
      await this.client.createTask({
        parent: this.options.queue,
        task: {
          name: `${this.options.queue}/tasks/${taskId}`,
          scheduleTime: { seconds: Math.ceil(Date.parse(at) / 1000) },
          // Matches the Cloud Run request timeout.
          dispatchDeadline: { seconds: 60 },
          httpRequest: {
            url,
            httpMethod: "POST",
            oidcToken: {
              serviceAccountEmail: this.options.invokerEmail,
              audience: this.options.publicUrl,
            },
          },
        },
      });
      return "scheduled";
    } catch (err) {
      if ((err as { code?: number }).code === ALREADY_EXISTS) return "duplicate";
      throw err;
    }
  }
}
