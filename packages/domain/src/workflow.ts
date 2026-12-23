import {
  type EpicBreakdown,
  type EpicBreakdownStore,
  type MergeMode,
  type Project,
  type Question,
  type Run,
  type RunStore,
  type Stage,
  type Workflow,
  type WorkflowAction,
  type WorkflowActor,
  type WorkflowRunning,
  type WorkflowStep,
  type WorkTracker,
} from "@andy/contracts";
import { autoPlanHold, autoPlanStarts } from "./auto-plan";
import { isInFlight } from "./dispatch-caps";

/**
 * Workflow strips (AI-536): for a milestone, an epic and a ticket, the steps it goes through,
 * where it is now, who acts next (Andy, the system or nobody) and what then runs on its own under
 * the project's automation settings. Pure and derived on read: the roadmap, the milestone page,
 * the ticket page and MCP `roadmap` / `status` call these, so they all say the same.
 *
 * Andy's rule (Dec 5): while a milestone or epic drafts, he must see that it runs, for how long,
 * whether questions wait (required vs optional) and his next move, or that there is none.
 */

/** The run steps that draft an epic's tickets: the agent task, or the direct turn (AI-527). */
export const EPIC_DRAFT_STEPS: readonly string[] = ["plan-epic", "epic-chat"];

export interface WorkflowSettings {
  autoRefine: boolean;
  autoBuild: boolean;
  /** As `effectiveMergeMode` reads it. */
  mergeMode: MergeMode;
  /**
   * Auto-plan (AI-546): the drafts it already started in its window
   * (`breakdown:<epicId>`), so it won't start them again; null when off or held by its daily cap.
   */
  autoPlan: ReadonlySet<string> | null;
}

export const workflowSettings = (
  p: Pick<Project, "autoRefine" | "autoBuild" | "mergeMode"> & {
    autoPlan?: Project["autoPlan"] | undefined;
    autoPlanState?: Project["autoPlanState"] | undefined;
  },
  now: Date = new Date(),
): WorkflowSettings => {
  const plan = { autoPlan: p.autoPlan ?? false, autoPlanState: p.autoPlanState ?? null };
  return {
    autoRefine: p.autoRefine,
    autoBuild: p.autoBuild,
    mergeMode: p.mergeMode ?? "manual",
    autoPlan:
      plan.autoPlan && !autoPlanHold(plan, now)
        ? new Set(autoPlanStarts(plan.autoPlanState, now).map((x) => x.target))
        : null,
  };
};

/** Whether auto-plan will start this draft on its own (on, not held, not started today). */
export const autoPlanWillDraft = (s: WorkflowSettings, target: string): boolean =>
  s.autoPlan !== null && !s.autoPlan.has(target);

/** What a strip says while auto-plan, not Andy, starts the next draft. */
export const AUTO_PLAN_NEXT =
  "Auto-plan starts it on its next sweep (opening the roadmap or inbox runs one); the draft waits for you in Needs-you.";

/** A run in flight, as a strip shows it. */
export interface RunningFact {
  runId: string;
  since: string | null;
}

/** Open questions: required ones block a redraft, optional ones keep the recommendation. */
export interface QuestionCounts {
  required: number;
  optional: number;
}

export const projectPath = (projectId: string) => `/p/${encodeURIComponent(projectId)}`;
export const milestoneHref = (projectId: string, milestoneId: string, hash?: string) =>
  `${projectPath(projectId)}/m/${encodeURIComponent(milestoneId)}${hash ? `#${hash}` : ""}`;
export const ticketHref = (projectId: string, key: string, hash?: string) =>
  `${projectPath(projectId)}/t/${key}${hash ? `#${hash}` : ""}`;
export const runHref = (projectId: string, runId: string) =>
  `${projectPath(projectId)}/runs/${encodeURIComponent(runId)}`;

/** The section ids the strip's links land on (kept in step with the web pages). */
export const WORKFLOW_ANCHORS = {
  epics: "milestone-epics",
  breakdown: "breakdown",
  questions: "questions",
} as const;

export const workflowCount = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** "2 required questions" / "1 required and 3 optional questions" / "3 optional questions". */
export function questionWords(q: QuestionCounts): string {
  if (q.required && q.optional) {
    return `${q.required} required and ${q.optional} optional ${q.required + q.optional === 1 ? "question" : "questions"}`;
  }
  if (q.required) return workflowCount(q.required, "required question");
  return workflowCount(q.optional, "optional question");
}

const openCounts = (q: QuestionCounts | null): QuestionCounts | null =>
  q && q.required + q.optional > 0 ? q : null;

function steps(
  all: readonly (readonly [key: string, label: string])[],
  current: string,
  everything = false,
): WorkflowStep[] {
  const at = all.findIndex(([key]) => key === current);
  return all.map(([key, label], i) => ({
    key,
    label,
    state: everything || i < at ? "done" : i === at ? "current" : "todo",
  }));
}

export interface WorkflowShape {
  current: string;
  actor: WorkflowActor;
  headline: string;
  action?: WorkflowAction | null;
  next?: string | null;
  running?: WorkflowRunning | null;
  questions?: QuestionCounts | null;
  done?: boolean;
}

export function workflowFrom(
  all: readonly (readonly [string, string])[],
  s: WorkflowShape,
): Workflow {
  return {
    steps: steps(all, s.current, s.done),
    current: s.current,
    actor: s.actor,
    headline: s.headline,
    action: s.actor === "andy" ? (s.action ?? null) : null,
    next: s.next ?? null,
    running: s.running ?? null,
    questions: openCounts(s.questions ?? null),
  };
}

/** The first in-flight run of `steps` among `runs`, oldest first. */
export function runningOf(
  runs: readonly Pick<Run, "id" | "step" | "status" | "deadline" | "startedAt" | "createdAt">[],
  stepsOf: readonly string[],
  now: Date,
): RunningFact | null {
  const found = runs
    .filter((r) => stepsOf.includes(r.step) && isInFlight(r, now))
    .map((r) => ({ runId: r.id, since: r.startedAt ?? r.createdAt ?? null }))
    .sort((a, b) => (a.since ?? "").localeCompare(b.since ?? ""));
  return found[0] ?? null;
}

/**
 * A waiting breakdown's open questions, required vs optional: each asked question is matched to
 * its place in the proposal (`questionIds` follows `proposal.questions`).
 */
export function breakdownQuestionCounts(
  breakdown: Pick<EpicBreakdown, "questionIds" | "proposal">,
  openIds: ReadonlySet<string>,
): QuestionCounts {
  const counts = { required: 0, optional: 0 };
  breakdown.questionIds.forEach((id, i) => {
    if (!openIds.has(id)) return;
    if (breakdown.proposal.questions[i]?.required) counts.required += 1;
    else counts.optional += 1;
  });
  return counts;
}

// ── Epic ────────────────────────────────────────────────────────────────────

export const EPIC_STEPS = [
  ["draft", "Draft tickets"],
  ["answer", "Answer questions"],
  ["approve", "Approve"],
  ["build", "Build"],
  ["done", "Done"],
] as const;

export interface EpicWorkflowInput {
  projectId: string;
  key: string;
  stage: Stage;
  /** A top-level epic takes a breakdown; a child epic only builds. */
  topLevel: boolean;
  /** Why drafting can't start (no milestone, milestone not approved); null: it can. */
  blocker: string | null;
  /** Its non-epic tickets, not Cancelled, and how many of them wait on Andy or run. */
  tickets: { total: number; done: number; needsYou: number; active: number };
  /** Its breakdown, as stored; null: none. */
  breakdown: Pick<EpicBreakdown, "status" | "proposal" | "toUpNext" | "ticketIds"> | null;
  /** Open questions on the waiting breakdown; null when none waits. */
  questions: QuestionCounts | null;
  /** A drafting turn or task in flight. */
  drafting: RunningFact | null;
  settings: WorkflowSettings;
  /** Auto-plan (AI-546) drafts it on its own: its milestone is current and it hasn't started. */
  autoPlan?: boolean;
  /** AI-817: keys of open epics that cover its Done when, so auto-plan skips it; null: none. */
  coveredBy?: readonly string[] | null;
}

export function approvalNext(s: WorkflowSettings, toUpNext: boolean): string {
  if (!toUpNext) return "Approving creates the tickets in Ideas; move them to Up next to refine.";
  return s.autoRefine
    ? `Approving creates the tickets in Up next; auto-refine picks them up${s.autoBuild ? ", then auto-build" : ""}.`
    : "Approving creates the tickets in Up next; refine each to make it Ready.";
}

export function buildNextLine(s: WorkflowSettings): string {
  const refine = s.autoRefine ? "auto-refine readies Up next tickets" : "you refine each ticket";
  const build = s.autoBuild ? "auto-build starts Ready ones in order" : "you start each build";
  const merge =
    s.mergeMode === "manual"
      ? "you merge each PR"
      : `PRs merge on their own when clean (${s.mergeMode})`;
  return `Then ${refine}, ${build}, and ${merge}.`;
}

/** The workflow of one epic. Pure. */
export function epicWorkflow(e: EpicWorkflowInput, _now: Date): Workflow {
  const here = ticketHref(e.projectId, e.key);
  const breakdownHref = ticketHref(e.projectId, e.key, WORKFLOW_ANCHORS.breakdown);
  const running: WorkflowRunning | null = e.drafting
    ? {
        label: `Claude is drafting tickets for ${e.key}`,
        since: e.drafting.since,
        href: runHref(e.projectId, e.drafting.runId),
      }
    : null;
  const w = (s: WorkflowShape) => workflowFrom(EPIC_STEPS, { running, ...s });
  if (e.stage === "done" || e.stage === "cancelled") {
    return w({
      current: "done",
      actor: "nobody",
      headline: e.stage === "done" ? `${e.key} is done.` : `${e.key} was cancelled.`,
      done: e.stage === "done",
    });
  }
  if (e.stage === "ready_for_review" && e.tickets.total > 0 && e.tickets.done === e.tickets.total) {
    return w({
      current: "done",
      actor: "andy",
      headline: "Every ticket is Done: it waits for your check.",
      action: { label: "Check it and move it to Done", href: here, do: "done" },
    });
  }
  const b = e.breakdown;
  const waiting = b && (b.status === "proposed" || b.status === "approving");
  if (e.topLevel && e.drafting && !waiting) {
    return w({
      current: "draft",
      actor: "system",
      headline: "Claude is drafting its tickets.",
      next: "Nothing for you yet. When it finishes, its questions and the drafted tickets show on the epic, and Needs-you lists them.",
    });
  }
  if (e.topLevel && b?.status === "approving") {
    return w({
      current: "approve",
      actor: "system",
      headline: "Creating the approved tickets.",
      next: approvalNext(e.settings, b.toUpNext),
    });
  }
  if (e.topLevel && b?.status === "proposed") {
    const q = e.questions ?? { required: 0, optional: 0 };
    const count = workflowCount(b.proposal.tickets.length, "drafted ticket");
    if (e.drafting) {
      return w({
        current: "answer",
        actor: "system",
        headline: `Claude is redrafting with your answers (${count} so far).`,
        questions: q,
        next: "Nothing for you yet. The new draft replaces this one; any new questions show on it.",
      });
    }
    if (q.required > 0) {
      return w({
        current: "answer",
        actor: "andy",
        headline: `${count} wait on ${questionWords(q)}.`,
        action: {
          label: `Answer ${workflowCount(q.required, "required question")}`,
          href: breakdownHref,
        },
        questions: q,
        next: "Answering the last required one redrafts on its own; then you approve.",
      });
    }
    return w({
      current: "approve",
      actor: "andy",
      headline: q.optional
        ? `${count} ready. ${workflowCount(q.optional, "optional question")} left: the draft uses Claude's recommendation for each.`
        : `${count} ready, no questions open.`,
      action: { label: `Approve ${count}`, href: breakdownHref },
      questions: q,
      next: approvalNext(e.settings, true),
    });
  }
  if (e.tickets.total === 0) {
    if (!e.topLevel) {
      return w({
        current: "draft",
        actor: "andy",
        headline: "No tickets yet.",
        action: { label: "Add a ticket", href: here },
      });
    }
    if (e.blocker) {
      return w({ current: "draft", actor: "andy", headline: e.blocker, action: null });
    }
    if (e.autoPlan && !b) {
      return w({
        current: "draft",
        actor: "system",
        headline: "No tickets yet: auto-plan drafts them.",
        next: AUTO_PLAN_NEXT,
      });
    }
    const covered = e.coveredBy?.length ? e.coveredBy.join(", ") : null;
    return w({
      current: "draft",
      actor: "andy",
      headline:
        b?.status === "rejected"
          ? "Sent back: no draft waits."
          : covered
            ? `No tickets yet: auto-plan skips it, as ${covered} already ${e.coveredBy?.length === 1 ? "covers" : "cover"} its Done when. Cancel it, or draft what's left.`
            : "No tickets yet: nothing drafts.",
      action: {
        label: b?.status === "rejected" ? "Draft again" : "Draft tickets",
        href: breakdownHref,
      },
      next: "Claude drafts them in a few minutes, asks what it can't decide, and the draft waits here for your approval.",
    });
  }
  return w(buildingShape(here, e.tickets, e.settings));
}

export function buildingShape(
  here: string,
  t: EpicWorkflowInput["tickets"],
  s: WorkflowSettings,
): WorkflowShape {
  const left = t.total - t.done;
  if (t.needsYou > 0) {
    return {
      current: "build",
      actor: "andy",
      headline: `${workflowCount(t.needsYou, "ticket")} ${t.needsYou === 1 ? "waits" : "wait"} on you; ${t.done} of ${t.total} done.`,
      action: { label: `Open what ${t.needsYou === 1 ? "waits" : "wait"} on you`, href: here },
      next: buildNextLine(s),
    };
  }
  if (t.active > 0) {
    return {
      current: "build",
      actor: "system",
      headline: `${workflowCount(t.active, "ticket")} in progress or review; ${t.done} of ${t.total} done.`,
      next: `Nothing for you now. ${buildNextLine(s)}`,
    };
  }
  if (!s.autoBuild && left > 0) {
    return {
      current: "build",
      actor: "andy",
      headline: `${workflowCount(left, "ticket")} not started; auto-build is off.`,
      action: { label: "Start the next build", href: here },
      next: buildNextLine(s),
    };
  }
  return {
    current: "build",
    actor: "system",
    headline: `${workflowCount(left, "ticket")} queued; ${t.done} of ${t.total} done.`,
    next: `Nothing for you now. ${buildNextLine(s)} Tickets still in Ideas need a move to Up next.`,
  };
}

// ── Facts ───────────────────────────────────────────────────────────────────

/** The open question ids of a project, for `breakdownQuestionCounts`. */
export const openQuestionIds = (questions: readonly Pick<Question, "id" | "status">[]) =>
  new Set(questions.filter((q) => q.status === "open").map((q) => q.id));

/**
 * Reads a project's workflow facts (AI-536): three reads, each capped by its store (runs in
 * flight, waiting breakdowns, open questions). No breakdown store: none wait.
 */
export interface WorkflowFactSources {
  runs: Pick<RunStore, "listActive">;
  breakdowns: Pick<EpicBreakdownStore, "listWaiting"> | null;
  tracker: Pick<WorkTracker, "listQuestions">;
}

export async function readWorkflowFacts(
  deps: WorkflowFactSources,
  projectId: string,
): Promise<{ active: Run[]; breakdowns: EpicBreakdown[]; openQuestionIds: Set<string> }> {
  const [active, breakdowns, open] = await Promise.all([
    deps.runs.listActive(projectId),
    deps.breakdowns ? deps.breakdowns.listWaiting(projectId) : Promise.resolve([]),
    deps.tracker.listQuestions({ projectId, status: "open" }),
  ]);
  return { active, breakdowns, openQuestionIds: openQuestionIds(open) };
}
