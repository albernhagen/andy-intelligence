import {
  AUTOPILOT_ACTOR,
  AutopilotAnswers,
  AutopilotDeployFix,
  AutopilotDocFixes,
  AutopilotDrafts,
  AutopilotEpicSync,
  AutopilotEvalFix,
  AutopilotFreshBuild,
  AutopilotReviewFiling,
  AutopilotRoutine,
  AutopilotTasks,
  AutopilotUnownedClose,
  ChangeFollowUps,
  ChangeRecords,
  isRoutineKind,
} from "@andy/domain";
import type { AutopilotAction, CodeHost } from "@andy/contracts";
import { noReviewFindings } from "../config-proposals";
import type { ReleaseContext, projectReads } from "./releases";

export type ReadsContext = ReleaseContext & ReturnType<typeof projectReads>;

/**
 * Autopilot's slices (ADR-0258, ADR-0312, ADR-0428, ADR-0463), their Undo, change records and the
 * pass every slice ends with. Built after every service a slice acts through.
 */
export function autopilotServices(c: ReadsContext) {
  const { deps, late, now, runs, service, autopilot, autopilotLog: log } = c;
  // AI-718 (ADR-0258): Autopilot restarts failed tasks after a deploy or a commit on main, and
  // ends builds that found nothing to change; its Undo is Autopilot's.
  const autopilotTasks = autopilot
    ? new AutopilotTasks(deps.tracker, log, runs, service, c.catchUps, now)
    : null;
  late.autopilotTasks = autopilotTasks;
  // AI-869 (ADR-0326): a task stopped by the usage limit restarts once the quota reading shows
  // the limit reset; a pass is queued just after the next reset.
  autopilotTasks?.watchQuota(() => c.quota.status(), c.queue);
  // AI-924 (ADR-0312): Autopilot starts again a task that couldn't be dispatched once an hour
  // passed, and refines a not-ready Up next ticket once for what the Ready checklist misses.
  const autopilotRoutine = autopilot
    ? new AutopilotRoutine(deps.tracker, log, runs, service, c.queue, now)
    : null;
  // AI-868: a project's model settings saved may let a task that couldn't start route now.
  // AI-1083: the pass runs on the background queue, so the save answers once it is written.
  c.routing?.onProjectSaved(autopilotTasks ? c.autopilotPass : null);
  // AI-1024: Andy's accept of a held question also starts the repair refine for the fields the
  // Ready checklist still misses, as his own Do all, so the ticket leaves Needs-you.
  const repairRoutine = autopilotRoutine;
  service.setHeldAccepted(
    repairRoutine
      ? async (projectId, ticketId, actor) =>
          // AI-1015: Autopilot's own accept runs the repair under its own rule and caps.
          (actor === AUTOPILOT_ACTOR
            ? await repairRoutine.actOwn(projectId, ticketId)
            : await repairRoutine.actNow(projectId, ticketId, actor)
          ).outcome === "done"
      : null,
  );
  // AI-1413 (ADR-0687): Autopilot closes an unowned PR whose note recommends closing, on its pass.
  const unownedClose =
    autopilot && c.host ? new AutopilotUnownedClose(deps.tracker, log, c.host, now) : null;
  // AI-1415 (ADR-0709): Autopilot sends the weekly review's Architecture fixes as a docs PR.
  const docFixes = autopilot
    ? new AutopilotDocFixes(deps.tracker, log, c.sectionEdits, c.sections, now)
    : null;
  if (docFixes) autopilot?.onDocFixUndo((p, action, actor) => docFixes.putBack(p, action, actor));
  const slices = { routine: autopilotRoutine, unownedClose, docFixes, ...autopilotSlices(c) };
  if (autopilot && autopilotTasks) wireTicketUndo(autopilot, autopilotTasks, slices);
  const changeRecords = changeRecordServices(c);
  const autopilotDrafts = draftServices(c);
  wirePass(autopilotTasks, { ...slices, drafts: autopilotDrafts, config: autopilot });
  return { autopilotTasks, autopilotRoutine, autopilotDrafts, changeRecords };
}

/** The slices that act on one flag each, and the recommended answers (AI-865, AI-866, AI-867, AI-943, AI-1015, AI-1181). */
function autopilotSlices(c: ReadsContext) {
  const { deps, late, now, runs, service, autopilot, autopilotLog: log } = c;
  // AI-865: Autopilot presses an `epic_sync` flag's button once, as soon as it is raised.
  const epicSync = autopilot ? new AutopilotEpicSync(deps.tracker, log, service, now) : null;
  late.epicSyncPress = epicSync
    ? (projectId, epicId) => epicSync.onFlagged(projectId, epicId)
    : null;
  // AI-943 (ADR-0463): Autopilot files a weekly review's high and critical findings and the weekly
  // summary's recommended next tickets as Ideas tickets, as each lands.
  const reviewFiling =
    autopilot && deps.systemReviews && c.systemReviewsPage
      ? new AutopilotReviewFiling({
          tracker: deps.tracker,
          store: log,
          reviews: deps.systemReviews,
          page: c.systemReviewsPage,
          tickets: service,
          now,
        })
      : null;
  if (reviewFiling) {
    c.weeklyReviews?.onRecorded((run) => reviewFiling.onRun(run));
    c.systemReviewSummaries?.onWritten((summary) => reviewFiling.onSummary(summary));
  }
  // AI-866: Autopilot presses a `fix_cap` flag's button once per ticket, as soon as it is raised.
  const freshBuild = autopilot
    ? new AutopilotFreshBuild(deps.tracker, log, c.freshBuilds, runs, now)
    : null;
  c.fixer.onCapFlagged = freshBuild
    ? (projectId, ticketId) => freshBuild.onFlagged(projectId, ticketId)
    : null;
  // AI-867: Autopilot starts one fix build per ticket on a `deploy_failed` flag, on its pass.
  const deployFix = autopilot
    ? new AutopilotDeployFix(deps.tracker, log, runs, now, c.queue)
    : null;
  // AI-1181: Autopilot starts one fix build per ticket on an `eval_regressed` flag, on its pass.
  const evalFix = autopilot ? new AutopilotEvalFix(deps.tracker, log, runs, now, c.queue) : null;
  // AI-1015 (ADR-0428): Autopilot takes the recommended answers on tickets within the project's
  // Tolerance; every pass ends with it, under its own caps.
  // AI-1431: it reads the PRs a question names, so "has PR #N merged?" needs no answer from Andy.
  const answers = autopilot
    ? new AutopilotAnswers(deps.tracker, log, service, runs, { now, ...prReader(c.host) })
    : null;
  return { epicSync, reviewFiling, freshBuild, deployFix, evalFix, answers };
}

/** AI-1431: the answers pass's read-only PR state reader, when there is a code host. */
function prReader(host: Pick<CodeHost, "getPullRequest"> | null | undefined) {
  if (!host) return {};
  return {
    prState: async (repo: string, n: number) => (await host.getPullRequest(repo, n))?.state ?? null,
  };
}

interface Slices {
  routine: AutopilotRoutine | null;
  epicSync: AutopilotEpicSync | null;
  reviewFiling: AutopilotReviewFiling | null;
  freshBuild: AutopilotFreshBuild | null;
  deployFix: AutopilotDeployFix | null;
  evalFix: AutopilotEvalFix | null;
  answers: AutopilotAnswers | null;
  unownedClose: AutopilotUnownedClose | null;
  docFixes: AutopilotDocFixes | null;
}

type UndoSlice = Pick<AutopilotTasks, "putBack">;

/** Each Autopilot ticket action's Undo goes to the slice that took it. */
function wireTicketUndo(
  autopilot: NonNullable<ReadsContext["autopilot"]>,
  tasks: AutopilotTasks,
  s: Slices,
) {
  // The slice that put back each kind it logs; the rest are the routine's or the tasks'.
  const byKind: Partial<Record<string, UndoSlice | null>> = {
    accept_recommendation: s.answers,
    // AI-1053: an Take recommended answer reopens the same way (one question, Andy's).
    answer_recommended: s.answers,
    file_review_ticket: s.reviewFiling,
    recompute_epic_stage: s.epicSync,
    fresh_build: s.freshBuild,
    deploy_fix_build: s.deployFix,
    eval_fix_build: s.evalFix,
    close_unowned_pr: s.unownedClose,
  };
  autopilot.onTicketUndo((projectId, action, actor) => {
    const slice = byKind[action.kind];
    if (slice) return slice.putBack(projectId, action, actor);
    return s.routine && isRoutineKind(action.kind)
      ? s.routine.putBack(projectId, action, actor)
      : tasks.putBack(projectId, action, actor);
  });
}

/**
 * Change records (AI-941, ADR-0507). AI-947 (ADR-0512): after each verdict pass, Autopilot opens
 * a revert PR on `worse` and a retire PR on a rule's `no_effect` twice, logged with Undo (which
 * closes the PR).
 */
function changeRecordServices({ deps, now, host, autopilot, autopilotLog }: ReadsContext) {
  const changeRecords = deps.changeRecords
    ? new ChangeRecords({
        store: deps.changeRecords,
        configChanges: deps.configChanges ?? null,
        tracker: deps.tracker,
        runs: deps.runs,
        improveRuns: deps.improveRuns ?? null,
        findings: deps.reviewFindings ?? noReviewFindings,
        now,
      })
    : null;
  if (changeRecords && deps.changeRecords && autopilot) {
    const followUps = new ChangeFollowUps({
      store: deps.changeRecords,
      measure: (projectId, signal, from, to) => changeRecords.measure(projectId, signal, from, to),
      tracker: deps.tracker,
      configChanges: deps.configChanges ?? null,
      host,
      log: autopilotLog,
      now,
    });
    changeRecords.onPass(() => followUps.run());
    autopilot.onChangeUndo((projectId, action) => followUps.putBack(projectId, action));
  }
  return changeRecords;
}

/**
 * AI-720 (ADR-0268): Autopilot approves epic breakdowns with no open required question once
 * their grace period ends; every Autopilot pass ends with it, and its Undo is Autopilot's.
 */
function draftServices({ deps, late, now, autopilot, breakdowns, autopilotLog }: ReadsContext) {
  const autopilotDrafts =
    autopilot && breakdowns && deps.epicBreakdowns
      ? new AutopilotDrafts(
          deps.tracker,
          autopilotLog,
          deps.epicBreakdowns,
          breakdowns,
          deps.watchdog?.queue ?? null,
          now,
        )
      : null;
  late.autopilotDrafts = autopilotDrafts;
  if (autopilot && autopilotDrafts) {
    autopilot.onBreakdownUndo((projectId, action, actor) =>
      autopilotDrafts.putBack(projectId, action, actor),
    );
  }
  return autopilotDrafts;
}

/**
 * Each pass ends with the slices' own passes, within what is left of its cap. AI-924: routine
 * flags first, then the drafts, within what is left. AI-1041: config proposals with a
 * recommendation, on every pass, not only after a sweep.
 */
function wirePass(
  tasks: AutopilotTasks | null,
  s: Slices & {
    drafts: AutopilotDrafts | null;
    config: ReadsContext["autopilot"];
  },
) {
  const { routine, epicSync, freshBuild, deployFix, evalFix, answers, drafts, config } = s;
  const { unownedClose, docFixes } = s;
  const any = [
    routine,
    drafts,
    epicSync,
    freshBuild,
    deployFix,
    evalFix,
    answers,
    config,
    unownedClose,
    docFixes,
  ];
  if (!any.some(Boolean)) return;
  // In order, each within what is left of the pass's budget. AI-865: an `epic_sync` flag
  // Autopilot didn't press when raised; AI-866: a `fix_cap` flag likewise; AI-867: a
  // `deploy_failed` flag's one fix build; AI-1181: an `eval_regressed` flag's; AI-1413: an
  // unowned PR whose `pr_unowned` note recommends closing it; then drafts and config
  // proposals; AI-1415: last, the weekly review's doc fixes.
  type Pass = (projectId: string, budget: number) => Promise<AutopilotAction[]>;
  const budgeted: Pass[] = [epicSync, freshBuild, deployFix, evalFix, unownedClose, drafts].flatMap(
    (slice) => (slice ? [(p: string, b: number) => slice.pass(p, b)] : []),
  );
  if (config) budgeted.push((p, b) => config.decideConfigChanges(p, b));
  if (docFixes) budgeted.push((p, b) => docFixes.pass(p, b));
  tasks?.onPass(async (projectId, budget) => {
    // AI-1015: recommended answers first, under their own caps (they spend none of `budget`);
    // a held question accepted may free the repair refine below.
    const answered = answers ? await answers.pass(projectId) : [];
    const taken = routine ? await routine.pass(projectId, budget) : [];
    for (const pass of budgeted) {
      if (budget - taken.length <= 0) break;
      taken.push(...(await pass(projectId, budget - taken.length)));
    }
    return [...answered, ...taken];
  });
}
