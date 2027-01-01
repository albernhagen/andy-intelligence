import { PLATFORM_REPO } from "@andy/github";
import {
  FileLeases,
  FreshBuilds,
  PackagesPrs,
  PlatformFixes,
  ReviewDispatches,
  TaskEvalService,
  TicketService,
  VerificationService,
  releaseHeldHandOffs,
  reportingOnly,
  subscriptionQuotaLevels,
  weeklyRegressionFiler,
} from "@andy/domain";
import { InMemoryFileLeaseStore } from "@andy/contracts";
import { recordMainReview } from "../review-findings";
import { workflowChecks } from "../workflow-checks";
import { gitHubLimit } from "../github/call-meter";
import type { MergeContext, dispatchServices } from "./dispatch";
import { PLATFORM_PROJECT_ID, need } from "./types";

export type DispatchContext = MergeContext & ReturnType<typeof dispatchServices>;

/** The ticket service, and the platform fixes, fresh builds and file leases the run service uses. */
export function ticketServices(c: DispatchContext) {
  const { deps, late, now, runs, fixer } = c;
  const service = new TicketService(
    deps.tracker,
    runs,
    // AI-1082: a ticket change answers once saved; its build-queue tick runs on the queue.
    c.wakeSoon,
    now,
    c.routingStore,
    c.tickets,
    // AI-1012: a hand or session move into Ready for review gets the no-PR check instead.
    (ticket) =>
      ticket.stage === "ready_for_review"
        ? c.verifying.enteredReview(ticket)
        : c.verifying.entered(ticket),
    // AI-481: answering an epic breakdown's last open decision redrafts it with the answers, as
    // the one who answered; a refusal (drafts used, a cap) leaves the Redraft button. AI-527:
    // directly on Claude when chat is on (the answer waits for it), else an agent task.
    async (question, actor) => {
      try {
        const { breakdowns, epicDrafts } = late;
        if (breakdowns && (await breakdowns.redraftDue(question))) {
          const result = epicDrafts
            ? await epicDrafts.draft(question.projectId, question.ticketId, actor)
            : await runs.requestEpicTask(question.projectId, question.ticketId, actor);
          if ("kind" in result && result.kind === "failed") throw new Error(result.reason);
        }
      } catch (err) {
        console.log(
          JSON.stringify({
            severity: "WARNING",
            message: "epic breakdown redraft not started",
            component: "epic-breakdown",
            questionId: question.id,
            reason: err instanceof Error ? err.message : String(err),
          }),
        );
      }
    },
  );
  late.service = service;
  // AI-654 (ADR-0237): a build the platform failed files a fix ticket in the platform's project
  // and waits on it; the fix reaching Done restarts the builds waiting on it. Every project.
  const platformFixes = new PlatformFixes(
    deps.tracker,
    () => late.service,
    runs,
    deps.runs,
    PLATFORM_PROJECT_ID,
    now,
  );
  runs.setPlatformFixer(platformFixes);
  // AI-1435 (ADR-0706): a build that needs packages its repo lacks gets a PR that adds them, and
  // starts again when it merges.
  const packagesPrs = new PackagesPrs(c.host, deps.tracker, deps.runs, runs, now);
  runs.setPackagesPrs(packagesPrs);
  c.unownedPrs?.releasePackagesWith(packagesPrs);
  // AI-866: a `fix_cap` flag's button closes the PR and builds fresh from main, once per ticket.
  const freshBuilds = new FreshBuilds(deps.tracker, runs, c.host);
  runs.setFreshBuilder(freshBuilds);
  runs.setProcedureSha(deps.platformSha ?? null);
  runs.setQuota(c.quotaStore);
  // AI-847 (ADR-0307): builds take file leases on their touches; merged or closed PRs release them.
  const fileLeases = new FileLeases(deps.fileLeases ?? new InMemoryFileLeaseStore(), now);
  runs.setFileLeases(fileLeases);
  // AI-1063: a `fix_cap` flag with the fresh build spent releases the ticket's lease.
  fixer.leases = fileLeases;
  // AI-982 (ADR-0481): leftover should-fix findings become follow-up tickets in Up next.
  fixer.deferrals = {
    create: (projectId, input) => service.create(projectId, input, "system", { upNext: true }),
    origin: c.origin,
  };
  // AI-917: starts wait (Andy's queue) while GitHub's API limit for the App is used up.
  runs.setGitHubLimit(() => gitHubLimit.limitedUntil());
  return { service, platformFixes, freshBuilds, fileLeases };
}

export type TicketContext = DispatchContext & ReturnType<typeof ticketServices>;

/** Task evals (AI-700, ADR-0245) and the verify task a deploy starts (AI-188, ADR-0159). */
export function evalsAndVerification(c: TicketContext) {
  const { deps, late, now, runs, service, host } = c;
  // AI-700 (ADR-0245): task eval runs read their cases from the platform repo and start each
  // case as an eval task through `runs`, which tells them when it ends.
  const taskEvals = deps.taskEvals
    ? new TaskEvalService(
        deps.taskEvals,
        runs,
        deps.tracker,
        // AI-1146 (ADR-0480): evals report on PRs without holding them, until Andy turns it on.
        host ? reportingOnly(host) : null,
        c.quotaStore,
        PLATFORM_REPO,
        now,
        undefined,
        deps.runs,
        // AI-885: the `task-evals` check links to the runs page; https only.
        c.origin,
      )
    : null;
  runs.setTaskEvals(taskEvals);
  // AI-1163: a weekly run on main that scored worse files a flagged ticket in the platform's
  // project, with the cases that got worse and the changes merged since main's run before.
  taskEvals?.setRegressionFiler(
    weeklyRegressionFiler({
      tracker: deps.tracker,
      tickets: () => late.service,
      host,
      repo: PLATFORM_REPO,
      projectId: PLATFORM_PROJECT_ID,
      now,
      // AI-1181: Autopilot's pass, queued, starts the fix build while Autopilot is on.
      filed: async (projectId) => {
        if (late.autopilotTasks) await c.autopilotPass(projectId);
      },
    }),
  );
  service.setTicketClosed((ticket) => c.platformFixes.closed(ticket));
  // AI-1286: a closed ticket also releases the held hand-off steps it was the last blocker of;
  // a failed release fails the queued delivery, so it is retried.
  service.setHeldRelease(async (ticket) => {
    await releaseHeldHandOffs(deps.tracker, ticket, now());
  });
  // AI-1088: a closed ticket's follow-ups and a held accept's repair refine run on the queue, so
  // the move, cancel or accept answers once it is saved.
  service.setFollowUpQueue(c.queue);
  // AI-872: a merge_hold flag leaves Needs-you only while the To merge list shows its PR.
  service.setToMergeRuns(deps.runs);
  const { deployFixes } = c;
  // AI-188: a deploy to a project's first environment starts its verify task (ADR-0159).
  const verification =
    deps.deployments && host
      ? new VerificationService({
          tracker: deps.tracker,
          deployments: deps.deployments,
          codeHost: host,
          starter: runs,
          tickets: service,
          // ADR-0270: one health check of the deployed app before anything else.
          ...(deps.healthProbe ? { health: deps.healthProbe } : {}),
          quotaLevels: async (projectId) =>
            subscriptionQuotaLevels(c.quotaStore, await runs.routingOf(projectId), now()),
          // AI-659: a failed deploy run is left to its Fix deploy ticket and sends no ticket back.
          ...(deployFixes
            ? {
                openDeployFix: (repo: string, runId: string | null) =>
                  deployFixes.openFix(repo, runId),
              }
            : {}),
          now,
        })
      : null;
  late.verification = verification;
  // AI-1433 (ADR-0715): both PR reviews from the default branch's workflow; the ledger keeps the
  // commit and the verdict. AI-1518: its findings go where the ordinary reviews' do.
  const reviewDispatches =
    host && deps.reviewDispatches
      ? new ReviewDispatches({
          ledger: deps.reviewDispatches,
          codeHost: host,
          recordFindings: (review) => recordMainReview(need(late.services, "the services"), review),
          // AI-1520: the App a repo's branch rules may name as the source of the review checks.
          appId: async () =>
            (await need(late.services, "the services").connection?.get())?.appId ?? null,
          platformRepo: PLATFORM_REPO,
          now,
        })
      : null;
  c.fixer.reviewsFromMain = reviewDispatches;
  // AI-1434 (ADR-0745): a workflow edit merges without Andy only once both of these passed.
  c.merges.workflowChecks = workflowChecks(reviewDispatches);
  return { taskEvals, verification, reviewDispatches };
}
