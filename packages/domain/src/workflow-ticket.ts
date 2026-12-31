import {
  postDeployCriteriaOf,
  type TicketVerification,
  type BoardTicket,
  type EpicBreakdown,
  type Milestone,
  type MilestoneStatus,
  type Project,
  type Question,
  type Run,
  type Stage,
  type Ticket,
  type TicketEvent,
  type Workflow,
  type WorkflowDo,
  type WorkflowRunning,
} from "@andy/contracts";
import { currentMilestones } from "./auto-plan";
import { isInFlight, isPastDeadline } from "./dispatch-caps";
import { needsYouAdvice, type NeedsYouAdvice } from "./needs-you-reason";
import { openBlockerKeys } from "./status-line";
import {
  WORKING_STEP_LABELS,
  isRefining,
  shownStage,
  workingStep,
  type WorkingStep,
} from "./shown-stage";
import {
  EPIC_DRAFT_STEPS,
  WORKFLOW_ANCHORS,
  breakdownQuestionCounts,
  buildNextLine,
  workflowCount,
  epicWorkflow,
  openQuestionIds,
  runHref,
  runningOf,
  ticketHref,
  workflowFrom,
  workflowSettings,
  autoPlanWillDraft,
  type RunningFact,
  type WorkflowSettings,
  type WorkflowShape,
} from "./workflow";
import { WAITING_FOR_RUNNER, waitsForRunner } from "./watchdog";
import { coveringEpics } from "./epic-coverage";

/** A ticket's workflow strip, and one ticket's or epic's from what its page reads (AI-536). */

// ── Ticket ──────────────────────────────────────────────────────────────────

export interface TicketWorkflowInput {
  projectId: string;
  key: string;
  stage: Stage;
  archived: boolean;
  /** In Up next (a Backlog ticket with an Up next place). */
  upNext: boolean;
  needsAttention: boolean;
  /**
   * The Needs-you headline and next step, when flagged (`needsYouAdvice`); `held` and `heldOnly`
   * name a not_ready ticket's held questions (AI-1000).
   */
  advice:
    | ({ headline: string; nextStep: string } & Partial<Pick<NeedsYouAdvice, "held" | "heldOnly">>)
    | null;
  openQuestions: number;
  /**
   * The run in flight, if any. `status` when known (the board's latest run may have ended): only a
   * queued or running refine makes the ticket Working (Refining), as on the board.
   */
  run:
    | (RunningFact & {
        step: string;
        status?: string;
        deadline?: string | null;
        /** AI-1495: since when it waits for a GitHub runner; null or absent: it doesn't. */
        runnerWaitSince?: string | null;
      })
    | null;
  /** The latest linked PR. */
  pr: { number: number; url: string; state: string } | null;
  /** Open blockers' keys. */
  blockedBy: readonly string[];
  /** How a verify verdict moved it to Done (ADR-0239); null or absent: not through one. */
  verification?: TicketVerification | null;
  /** ADR-0270: criteria the post-deploy check looks at; 0 or absent: the health check alone. */
  postDeployChecks?: number;
  settings: WorkflowSettings;
}

/**
 * The four stages Andy sees (AI-910, ADR-0361). Refine, Ready, build, review and the post-deploy
 * check are sub-steps of Working: the Working step carries the current one as its `detail`.
 */
const TICKET_STEPS = [
  ["ideas", "Ideas"],
  ["up_next", "Up next"],
  ["working", "Working"],
  ["done", "Done"],
] as const;

const RUN_WORDS: Record<string, string> = {
  refine: "Refining",
  plan: "Planning",
  build: "Building",
  review: "Reviewing",
  verify: "Checking the deployed change",
  sync: "Updating from main",
  fix: "Fixing failed checks",
};

/** Each step's task in plain words, for "the refine task" and "Refine paused" (AI-1246). */
const STEP_NOUNS: Record<string, string> = {
  refine: "refine",
  plan: "plan",
  build: "build",
  review: "review",
  verify: "post-deploy check",
  sync: "update from main",
  fix: "fix",
};
/** A step's task in plain words ("update from main" for `sync`); the Now strip's stuck reason too. */
export const stepNoun = (step: string) => STEP_NOUNS[step] ?? step;
const capitalized = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The steps Restart takes in place; others link to their task. */
const RESTARTABLE: ReadonlySet<string> = new Set<WorkflowDo>(["refine", "build"]);

/** A refine run that is queued or running; a run with no status is in flight by its caller. */
function refineInFlight(run: TicketWorkflowInput["run"]): boolean {
  if (run?.step !== "refine") return false;
  return run.status === undefined || isRefining({ step: run.step, status: run.status });
}

/** AI-1495: its job is queued on GitHub; a run with no status is in flight by its caller. */
const runnerWaits = (run: TicketWorkflowInput["run"]): boolean =>
  run !== null && waitsForRunner({ ...run, status: run.status ?? "running" });

/**
 * The task line: stuck once the task is queued or running past its deadline, its step's time cap;
 * else a refine is paused while the ticket waits on Andy's answer; else running (AI-1246).
 */
function runningLine(t: TicketWorkflowInput, now: Date): WorkflowRunning | null {
  if (!t.run) return null;
  const since = t.run.since;
  const href = runHref(t.projectId, t.run.runId);
  const noun = capitalized(stepNoun(t.run.step));
  if (isPastDeadline({ status: t.run.status ?? "running", deadline: t.run.deadline }, now)) {
    return { label: `${noun} stuck past its time cap (agent task)`, since, href, state: "stuck" };
  }
  // Only refine waits on answers; a build, review or fix keeps running while a question is open.
  if (t.openQuestions > 0 && t.run.step === "refine") {
    return { label: `${noun} paused: waits on your answer`, since, href, state: "paused" };
  }
  if (runnerWaits(t.run)) {
    const waiting = t.run.runnerWaitSince ?? since;
    return {
      label: `${noun} ${WAITING_FOR_RUNNER} (agent task)`,
      since: waiting,
      href,
      state: "running",
    };
  }
  return {
    label: `${RUN_WORDS[t.run.step] ?? "Running"} (agent task)`,
    since,
    href,
    state: "running",
  };
}

/** The workflow of one (non-epic) ticket. Pure. */
export function ticketWorkflow(t: TicketWorkflowInput, now: Date): Workflow {
  const here = ticketHref(t.projectId, t.key);
  const shown = {
    stage: t.stage,
    upNextRank: t.upNext ? "up" : null,
    refining: refineInFlight(t.run),
  };
  const stage = shownStage(shown);
  const current = stage === "cancelled" ? "done" : stage;
  const sub = workingStep(shown);
  const running = runningLine(t, now);
  // A paused or stuck task names itself under Working, not "Refining" (AI-1246).
  // AI-1495: nor "Building" while its job is still queued on GitHub.
  const waits = running?.state === "running" && runnerWaits(t.run);
  const state = waits ? "waiting" : running?.state;
  const detail =
    t.run && state && state !== "running" ? `${capitalized(stepNoun(t.run.step))} ${state}` : null;
  const w = (s: Omit<WorkflowShape, "current">) =>
    withWorkingDetail(workflowFrom(TICKET_STEPS, { current, running, ...s }), sub, detail);
  if (t.stage === "done" && !t.archived && t.verification === "not_verified") {
    return w({
      actor: "nobody",
      headline: "Done: deployed, not verified.",
      next: "Nothing checked its criteria on the live app: none could be seen there without signing in. Check it yourself if it matters.",
      done: true,
    });
  }
  if (t.stage === "done" || t.stage === "cancelled" || t.archived) {
    return w({
      actor: "nobody",
      headline: t.archived ? "Archived." : t.stage === "done" ? "Done." : "Cancelled.",
      done: t.stage === "done",
    });
  }
  if (t.run && running?.state === "stuck") {
    // AI-1246: past its time cap nothing moves it on and nothing flagged it: Andy restarts it,
    // ahead of an open question, since answering cannot wake a dead task.
    const noun = stepNoun(t.run.step);
    return w({
      actor: "andy",
      headline: `Stuck: the ${noun} task ran past its time cap and never reported back.`,
      action: RESTARTABLE.has(t.run.step)
        ? { label: `Restart the ${noun} task`, href: here, do: t.run.step as WorkflowDo }
        : { label: `Open the ${noun} task`, href: runHref(t.projectId, t.run.runId) },
      next: "A restart starts a fresh task; the stuck one no longer holds a slot.",
    });
  }
  if (t.openQuestions > 0) {
    return w({
      actor: "andy",
      headline: `Waits on ${workflowCount(t.openQuestions, "question")}.`,
      action: {
        label: `Answer ${workflowCount(t.openQuestions, "question")}`,
        href: ticketHref(t.projectId, t.key, WORKFLOW_ANCHORS.questions),
      },
      questions: { required: t.openQuestions, optional: 0 },
      next: "Answering lets the next step run on its own.",
    });
  }
  if (t.needsAttention) {
    // AI-1000: a held question is all it misses: name it and what Accept keeps.
    const advice = t.advice;
    const held = advice?.heldOnly ? advice.held?.[0] : undefined;
    if (advice && held) {
      return w({
        actor: "andy",
        headline: `${advice.headline}: ${held.question}`,
        action: { label: `Accept the recommendation: ${held.recommendation}`, href: here },
      });
    }
    return w({
      actor: "andy",
      headline: t.advice?.headline ?? "Flagged for you.",
      action: { label: t.advice?.nextStep ?? "Open what it needs", href: here },
    });
  }
  if (running) {
    return w({
      actor: "system",
      headline: `${running.label.replace(" (agent task)", "")}${waits ? "" : " now"}.`,
      next: "Nothing for you now.",
    });
  }
  const s = t.settings;
  switch (t.stage) {
    case "backlog":
      if (!t.upNext) {
        return w({
          actor: "andy",
          headline: "In Ideas: nothing runs until it moves to Up next.",
          action: { label: "Move it to Up next", href: here, do: "up_next" },
          next: s.autoRefine ? "Then auto-refine readies it." : "Then refine it to make it Ready.",
        });
      }
      return s.autoRefine
        ? w({
            actor: "system",
            headline: "In Up next: auto-refine picks it up.",
            next: "Then it moves to Ready.",
          })
        : w({
            actor: "andy",
            headline: "In Up next; auto-refine is off.",
            action: { label: "Refine it", href: here, do: "refine" },
          });
    case "ready":
      if (t.blockedBy.length > 0) {
        return w({
          actor: "system",
          headline: `Ready, blocked by ${t.blockedBy.join(", ")}.`,
          next: "It builds once they are Done.",
        });
      }
      return s.autoBuild
        ? w({
            actor: "system",
            headline: "Ready: auto-build starts it in queue order.",
            next: buildNextLine(s),
          })
        : w({
            actor: "andy",
            headline: "Ready; auto-build is off.",
            action: { label: "Start the build", href: here, do: "build" },
          });
    case "in_progress":
      return w({
        actor: "system",
        headline: "Building.",
        next: "A PR opens when the build ends.",
      });
    case "ready_for_review":
      if (t.pr && t.pr.state === "open") {
        return s.mergeMode === "manual"
          ? w({
              actor: "andy",
              headline: `PR #${t.pr.number} is open; merges are yours in this project.`,
              action: { label: `Review PR #${t.pr.number}`, href: t.pr.url },
            })
          : w({
              actor: "system",
              headline: `PR #${t.pr.number}: checks and review agents run.`,
              next: `It merges on its own when clean (${s.mergeMode}); a finding comes back to you.`,
            });
      }
      // AI-1012: no open PR, so no merge moves it on: the move to Done is Andy's (or Autopilot's).
      return w({
        actor: "andy",
        headline: "In review with no PR, so no merge will move it on.",
        action: { label: "Move to Done", href: here, do: "done" },
        next: "If the work isn't finished, move it back to In progress. An hour in, it shows in Needs-you, and Autopilot moves it to Done.",
      });
    case "verifying":
      return (t.postDeployChecks ?? 0) > 0
        ? w({
            actor: "system",
            headline: "Post-deploy check: looking at the deployed change.",
            next: `After the deploy's health check, a post-deploy check looks at ${workflowCount(t.postDeployChecks ?? 0, "criterion", "criteria")} on the live app; Done when they pass.`,
          })
        : w({
            actor: "system",
            headline: "Waiting for its deploy.",
            next: "Once the deploy's health check passes it goes to Done, deployed, not verified: none of its criteria can be seen on the live app without signing in.",
          });
  }
}

/** Names the Working sub-step under the Working step (AI-910); other steps carry none. */
function withWorkingDetail(w: Workflow, sub: WorkingStep | null, detail: string | null): Workflow {
  if (!sub) return w;
  return {
    ...w,
    steps: w.steps.map((s) =>
      s.key === "working" ? { ...s, detail: detail ?? WORKING_STEP_LABELS[sub] } : s,
    ),
  };
}

// ── One ticket or epic, from what its page reads ─────────────────────────────

export interface SubjectWorkflowInput {
  ticket: Ticket;
  project: Pick<Project, "id" | "autoRefine" | "autoBuild" | "mergeMode" | "deployKind"> &
    Partial<Pick<Project, "milestonesInOrder" | "autoPlan" | "autoPlanState">>;
  /** The project's tickets (an epic counts its own under it); a plain ticket needs only its blockers. */
  tickets: readonly Ticket[];
  /** The ticket's runs. */
  runs: readonly (Pick<Run, "id" | "step" | "status" | "deadline" | "startedAt" | "createdAt"> &
    Partial<Pick<Run, "runnerWaitSince">>)[];
  /** The ticket's questions. */
  questions: readonly Pick<Question, "id" | "status">[];
  /** An epic's breakdown; null: none or not an epic. */
  breakdown: Pick<
    EpicBreakdown,
    "status" | "proposal" | "toUpNext" | "ticketIds" | "questionIds"
  > | null;
  /** The project's milestones, for why an epic can't draft yet. */
  milestones: readonly Pick<Milestone, "id" | "name" | "status" | "order">[];
  /** The latest linked PR; null: none. */
  pr: { number: number; url: string; state: string } | null;
}

/** Every non-epic ticket under `epic`, child epics' included (a parent cycle is read once). */
function under(epic: Ticket, tickets: readonly Ticket[]): Ticket[] {
  const out: Ticket[] = [];
  const seen = new Set([epic.id]);
  const queue = [epic.id];
  while (queue.length) {
    const id = queue.shift();
    if (id === undefined) break;
    for (const t of tickets) {
      if (t.parentId !== id || t.archived || seen.has(t.id)) continue;
      seen.add(t.id);
      if (t.type === "epic") queue.push(t.id);
      else out.push(t);
    }
  }
  return out;
}

const MILESTONE_WORDS: Record<MilestoneStatus, string> = {
  not_reviewed: "not reviewed",
  approved: "approved",
  parked: "parked",
};

/** The workflow the ticket page and MCP `status` show for one ticket or epic. Pure. */
export function subjectWorkflow(s: SubjectWorkflowInput, now: Date): Workflow {
  const { ticket: t, project } = s;
  const settings = workflowSettings(project, now);
  const open = s.questions.filter((q) => q.status === "open");
  if (t.type === "epic") {
    return epicSubjectWorkflow(
      t,
      {
        project,
        tickets: s.tickets,
        milestones: s.milestones,
        runs: s.runs,
        breakdown: s.breakdown,
        openIds: openQuestionIds(open),
        settings,
      },
      now,
    );
  }
  // A run in flight, else one past its deadline the watchdog never settled: it shows as stuck.
  const live = s.runs.find((r) => isInFlight(r, now)) ?? s.runs.find((r) => isPastDeadline(r, now));
  return ticketWorkflow(
    {
      projectId: project.id,
      key: t.key,
      stage: t.stage,
      archived: t.archived,
      upNext: t.upNextRank !== null,
      needsAttention: t.needsAttention,
      advice: needsYouAdvice(t),
      openQuestions: open.length,
      run: live
        ? {
            runId: live.id,
            since: live.startedAt ?? live.createdAt ?? null,
            step: live.step,
            status: live.status,
            deadline: live.deadline,
            runnerWaitSince: live.runnerWaitSince ?? null,
          }
        : null,
      pr: s.pr,
      blockedBy: openBlockerKeys(t, s.tickets),
      verification: t.verification,
      postDeployChecks: postDeployCriteriaOf(t).length,
      settings,
    },
    now,
  );
}

/** What one epic's strip reads, besides the epic: the ticket page's reads, or the roadmap's. */
export interface EpicSubjectContext {
  project: Pick<Project, "id"> & Partial<Pick<Project, "milestonesInOrder">>;
  tickets: readonly Ticket[];
  milestones: readonly Pick<Milestone, "id" | "name" | "status" | "order">[];
  /** The epic's runs (the roadmap passes the project's runs in flight on this epic). */
  runs: readonly Pick<Run, "id" | "step" | "status" | "deadline" | "startedAt" | "createdAt">[];
  breakdown: SubjectWorkflowInput["breakdown"];
  /** Ids of the project's (or the epic's) open questions. */
  openIds: ReadonlySet<string>;
  settings: WorkflowSettings;
}

/**
 * One epic's strip (AI-536), shared by the ticket page, MCP `status` and the roadmap's epics
 * (AI-620), so they all say the same. Pure.
 */
export function epicSubjectWorkflow(t: Ticket, c: EpicSubjectContext, now: Date): Workflow {
  const kids = under(t, c.tickets).filter((k) => k.stage !== "cancelled");
  const milestone = c.milestones.find((m) => m.id === t.milestoneId);
  const topLevel = t.parentId === null;
  const blocker = !topLevel
    ? null
    : !milestone
      ? "Pick a milestone for this epic first: drafting needs an approved one."
      : milestone.status !== "approved"
        ? `${milestone.name} is ${MILESTONE_WORDS[milestone.status]}: approve it on the roadmap first.`
        : null;
  const waiting = c.breakdown?.status === "proposed";
  const autoPlans =
    topLevel &&
    kids.length === 0 &&
    autoPlanWillDraft(c.settings, `breakdown:${t.id}`) &&
    currentMilestones(c.milestones, c.tickets, c.project.milestonesInOrder ?? false).some(
      (m) => m.id === t.milestoneId,
    );
  // AI-817: the check auto-plan's sweep makes, so the strip never says it drafts a skipped epic.
  const coveredBy = autoPlans ? coveringEpics(t, c.tickets) : null;
  return epicWorkflow(
    {
      projectId: c.project.id,
      key: t.key,
      stage: t.stage,
      topLevel,
      blocker,
      tickets: {
        total: kids.length,
        done: kids.filter((k) => k.stage === "done").length,
        needsYou: kids.filter((k) => k.needsAttention && k.stage !== "done").length,
        active: kids.filter((k) =>
          ["in_progress", "ready_for_review", "verifying"].includes(k.stage),
        ).length,
      },
      breakdown: c.breakdown,
      questions: waiting && c.breakdown ? breakdownQuestionCounts(c.breakdown, c.openIds) : null,
      drafting: runningOf(c.runs, EPIC_DRAFT_STEPS, now),
      settings: c.settings,
      coveredBy,
      autoPlan: autoPlans && !coveredBy,
    },
    now,
  );
}

/**
 * A board ticket's strip (AI-620), from what the board read already carries: its open-question
 * count, its run in flight and its latest PR. The roadmap lists these under each epic. Pure.
 */
export function boardTicketWorkflow(
  t: BoardTicket,
  c: {
    projectId: string;
    tickets: readonly Ticket[];
    settings: WorkflowSettings;
  },
  now: Date,
): Workflow {
  const run = t.summary.run;
  const pr = t.summary.pullRequest;
  return ticketWorkflow(
    {
      projectId: c.projectId,
      key: t.key,
      stage: t.stage,
      archived: t.archived,
      upNext: t.upNextRank !== null,
      needsAttention: t.needsAttention,
      advice: needsYouAdvice(t),
      openQuestions: t.summary.openQuestions,
      run: run
        ? {
            runId: run.id,
            since: run.startedAt ?? run.createdAt ?? null,
            step: run.step,
            status: run.status,
            deadline: run.deadline ?? null,
            runnerWaitSince: run.runnerWaitSince ?? null,
          }
        : null,
      pr: pr ? { number: pr.number, url: pr.url, state: pr.state } : null,
      blockedBy: openBlockerKeys(t, c.tickets),
      verification: t.verification,
      postDeployChecks: postDeployCriteriaOf(t).length,
      settings: c.settings,
    },
    now,
  );
}

/** The latest `pr_linked` event's PR with its URL (events oldest first); null: none. */
const GITHUB_PR_URL = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/;

export function latestPullRequestLink(
  events: readonly Pick<TicketEvent, "kind" | "data">[],
): { number: number; url: string; state: string } | null {
  const e = events.findLast((ev) => ev.kind === "pr_linked");
  const { number, url, state } = e?.data ?? {};
  if (typeof number !== "number" || typeof url !== "string" || typeof state !== "string")
    return null;
  // Event data is written by agents: only a GitHub PR URL becomes a button.
  if (!GITHUB_PR_URL.test(url)) return null;
  return { number, url, state };
}
