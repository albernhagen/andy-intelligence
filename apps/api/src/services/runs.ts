import { ClaudeCodeActionsExecutor, PLATFORM_REPO } from "@andy/github";
import {
  AgentFileNotes,
  BuildDispatcher,
  CiFixRuns,
  EslintLayersService,
  ImproveRunsPage,
  ImproveService,
  ProjectTaskResults,
  RefineDispatcher,
  RunService,
  SyncRuns,
  VerifyResults,
  WEEKLY_REVIEW_KINDS,
  WeeklyReviewService,
  architectureReviewKind,
  mergedPrAuditKind,
  productReviewKind,
  type EpicBreakdownService,
  type FirstFillService,
  type VerifyTickets,
} from "@andy/domain";
import type { Ticket } from "@andy/contracts";
import { liveCheckReader } from "../live-check-evidence";
import { parseWorkflowYaml } from "../workflow-checks";
import type { BaseContext, spendServices } from "./spend";
import { PLATFORM_PROJECT_ID, need } from "./types";

export type SpendContext = BaseContext & ReturnType<typeof spendServices>;

/**
 * Where agent task results land: first fills, plan-epic tasks and verify verdicts. Each hands its result to a service built later, read from `late` when a task ends.
 */
export function taskResults({ deps, late, now }: SpendContext) {
  // AI-741: first-fill results are stored by the first-fill service, built later.
  const fillsLater: Pick<FirstFillService, "applyRun"> = {
    applyRun: (run, output) => {
      if (!late.firstFill) throw new Error("first fills need GitHub");
      return late.firstFill.applyRun(run, output);
    },
  };
  const projectTasks: ProjectTaskResults = new ProjectTaskResults(fillsLater);
  // AI-383: plan-epic tasks are checked, prompted and stored by the breakdown service, built
  // later with the ticket and milestone services; null without a breakdown or milestone store.
  const breakdowns = () => need(late.breakdowns, "the epic breakdown service");
  const epicTasks: Pick<EpicBreakdownService, "prepareTask" | "applyRun"> | null =
    deps.epicBreakdowns && deps.milestones
      ? {
          prepareTask: (project, epicRef, repo) => breakdowns().prepareTask(project, epicRef, repo),
          applyRun: (run, output) => breakdowns().applyRun(run, output),
        }
      : null;
  // AI-188: verify verdicts move their tickets through the ticket service, built later.
  const service = () => need(late.service, "the ticket service");
  const verifyTickets: VerifyTickets = {
    move: (projectId, ticketId, to, actor, opts): Promise<Ticket> =>
      service().move(projectId, ticketId, to, actor, opts),
    flag: (projectId, ticketId, actor, why): Promise<Ticket> =>
      service().flag(projectId, ticketId, actor, why),
    unflag: (projectId, ticketId, actor): Promise<Ticket> =>
      service().unflag(projectId, ticketId, actor),
  };
  const verifyResults: VerifyResults | null = deps.deployments
    ? new VerifyResults(deps.tracker, verifyTickets, deps.deployments, now)
    : null;
  return { projectTasks, epicTasks, verifyResults };
}

export type ResultsContext = SpendContext & ReturnType<typeof taskResults>;

/** The weekly Improve task and the weekly system reviews; both start through the run service. */
export function weeklyTasks({ deps, late, now, host, queue, milestones, appUrl }: ResultsContext) {
  const runs = () => need(late.runs, "the run service");
  // AI-1575: edits to agent rules files left out of pull requests, for the weekly catch-up.
  const agentFileNotes = deps.configChanges
    ? new AgentFileNotes({ changes: deps.configChanges, tracker: deps.tracker, now })
    : null;
  // AI-1117: the weekly Improve task; it starts through `runs`, which hands its result back.
  const improve: ImproveService | null = deps.improveRuns
    ? new ImproveService({
        tracker: deps.tracker,
        store: deps.improveRuns,
        runs: deps.runs,
        reviews: deps.systemReviews ?? null,
        // AI-1186: the repeated problems waiting for Improve (built later, with config proposals).
        repeated: deps.configChanges
          ? {
              listForImprove: (projectId) =>
                need(late.configProposals, "config proposals").listForImprove(projectId),
              takeForImprove: (projectId, runId) =>
                need(late.configProposals, "config proposals").takeForImprove(projectId, runId),
            }
          : null,
        agentFileNotes,
        start: (projectId, prompt) => runs().requestImprove(projectId, prompt),
        now,
        platformRepo: PLATFORM_REPO,
        // AI-1218: a managed project's platform fixes become tickets in project `ai` (the ticket
        // service is built later, before any task can report). AI-1213: capped per project per
        // day by the config change store; without it nothing is filed automatically.
        platformTickets: deps.configChanges
          ? {
              tracker: deps.tracker,
              tickets: {
                create: (projectId, input, actor) =>
                  need(late.service, "the ticket service").create(projectId, input, actor),
              },
              platformProjectId: PLATFORM_PROJECT_ID,
              appUrl,
              slots: deps.configChanges,
              now,
            }
          : null,
      })
    : null;
  // AI-1119: Improve runs under Insights and in MCP, read from the same store.
  const improveRunsPage: ImproveRunsPage | null = deps.improveRuns
    ? new ImproveRunsPage(deps.improveRuns, deps.tracker)
    : null;
  const notes = deps.releaseNotes ?? null;
  // AI-588: weekly system reviews; their tasks start through `runs`, their results land in the
  // system review record. Null without the record's store.
  const weeklyReviews: WeeklyReviewService | null = deps.systemReviews
    ? new WeeklyReviewService({
        tracker: deps.tracker,
        store: deps.systemReviews,
        runs: deps.runs,
        start: (projectId, type, prompt) => runs().requestWeeklyReview(projectId, type, prompt),
        // AI-770: milestones that finished since the type's previous run are named in its prompt.
        milestones,
        queue,
        // AI-1508: the default branch's head, to skip a type's week when nothing merged.
        host,
        now,
        // AI-778: findings that name a drifted section propose its fix as a pending change.
        sections: {
          propose: (p, id, md, reason) =>
            need(late.sectionEdits, "section edits").propose(p, id, md, reason),
          // AI-1289: the page's review fixes this review did not propose again are dropped.
          pruneReviewFixes: (p, ids, kept) =>
            need(late.sectionEdits, "section edits").pruneReviewFixes(p, ids, kept),
        },
        // AI-1068: each merged-PR audit finding becomes a ticket in Ideas (the page is built later,
        // before any task can report).
        fileFinding: (run, findingId) => {
          if (!late.systemReviewsPage) throw new Error("the Reviews page isn't wired");
          const actor =
            run.source.kind === "weekly_review" && run.source.runId
              ? (`agent:${run.source.runId}` as const)
              : ("system" as const);
          return late.systemReviewsPage.fileFinding(run, findingId, actor);
        },
        // AI-828: an architecture review's proposed ESLint layers open as a PR by the App.
        layers: new EslintLayersService(deps.tracker, host, now),
        // AI-590: product reads the merged brief (the brief service is built later), the
        // milestones and the week's release notes.
        kinds: {
          ...WEEKLY_REVIEW_KINDS,
          // AI-1034: architecture sums the week's release notes into net code lines per package.
          architecture: architectureReviewKind({ notes, now }),
          // AI-1068: the merged-PR audit samples the week's merged PRs from the release notes.
          audit: mergedPrAuditKind({ notes, tickets: deps.tracker, now }),
          product: productReviewKind({
            brief: { merged: (projectId) => need(late.brief, "the brief").merged(projectId) },
            milestones,
            notes,
            now,
          }),
        },
      })
    : null;
  return { improve, agentFileNotes, improveRunsPage, weeklyReviews };
}

export type WeeklyContext = ResultsContext & ReturnType<typeof weeklyTasks>;

/**
 * The run service and the dispatchers that start through it: refines, builds, syncs (AI-72,
 * ADR-0083: queued sync runs go first, so open PRs catch up with main before new work) and CI
 * fixes (AI-443, ADR-0178: at most 2 per PR).
 */
export function runServices(c: WeeklyContext) {
  const { deps, late, now, host, quotaStore: quota, milestones } = c;
  const runs: RunService = new RunService(
    deps.tracker,
    deps.runs,
    host ? new ClaudeCodeActionsExecutor(host) : null,
    now,
    c.queue,
    async (projectId) => need(late.runEnded, "the run-end handler")(projectId),
    host,
    c.routingStore,
    c.spendGate,
    c.projectTasks,
    c.epicTasks,
    c.verifyResults,
    c.catalogNow,
    c.weeklyReviews,
  );
  late.runs = runs;
  late.epicMergedStart = (epic) => runs.integrateEpic(epic.projectId, epic.id);
  // AI-1557: whether a project's CI runs a check its build couldn't.
  runs.setCiReader({ parseYaml: parseWorkflowYaml, platformRepo: PLATFORM_REPO });
  runs.setImprove(c.improve); // AI-1117: the Improve task's results
  runs.setAgentFileNotes(c.agentFileNotes); // AI-1575
  // AI-1468: a live check's evidence, and the ticket moves its result makes (the ticket service is
  // built later). Without GitHub they don't start.
  runs.setLiveChecks(
    host
      ? {
          reader: liveCheckReader({
            tracker: deps.tracker,
            runs: deps.runs,
            host,
            canRead: (actor, projectId) => deps.projectAccess.canRead(actor, projectId),
          }),
          tickets: {
            move: (...args) => need(late.service, "the ticket service").move(...args),
          },
        }
      : null,
  );
  const refiner = new RefineDispatcher(deps.tracker, deps.runs, runs, now, milestones);
  const builder = new BuildDispatcher(deps.tracker, deps.runs, runs, now, quota, milestones);
  const syncer = new SyncRuns(deps.tracker, deps.runs, runs, host, now, quota);
  runs.setUpdateStarter(syncer); // AI-658, AI-1529: a `sync_cap` or `sync_stopped` flag's button
  const fixer = new CiFixRuns(deps.tracker, deps.runs, runs, host, now, quota);
  return { runs, refiner, builder, syncer, fixer };
}
