import {
  type EpicBreakdown,
  type MilestoneStatus,
  type Workflow,
  type WorkflowRunning,
} from "@andy/contracts";
import {
  AUTO_PLAN_NEXT,
  WORKFLOW_ANCHORS,
  approvalNext,
  autoPlanWillDraft,
  buildingShape,
  workflowCount,
  milestoneHref,
  projectPath,
  questionWords,
  runHref,
  ticketHref,
  workflowFrom,
  type QuestionCounts,
  type RunningFact,
  type WorkflowSettings,
  type WorkflowShape,
} from "./workflow";

/** A milestone's workflow strip (AI-536); shared parts in `workflow.ts`. */

// ── Milestone ───────────────────────────────────────────────────────────────

export const MILESTONE_STEPS = [
  ["approve", "Approve"],
  ["plan", "Plan epics"],
  ["breakdown", "Draft tickets"],
  ["build", "Build"],
  ["done", "Done"],
] as const;

/** One epic of a milestone, as its strip needs it. */
export interface MilestoneEpicFact {
  id: string;
  key: string;
  /** Done or Cancelled: it needs no tickets drafted. */
  closed?: boolean;
  /** Non-epic tickets under it, not Cancelled. */
  tickets: number;
  breakdown: Pick<EpicBreakdown, "status" | "proposal"> | null;
  questions: QuestionCounts | null;
  drafting: RunningFact | null;
}

export interface MilestoneWorkflowInput {
  projectId: string;
  milestone: { id: string; name: string; status: MilestoneStatus; done: boolean };
  /** Its top-level epics in roadmap order. */
  epics: readonly MilestoneEpicFact[];
  /** Summed over its epics' tickets. */
  counts: {
    needsYou: number;
    inReview: number;
    inProgress: number;
    notStarted: number;
    blocked: number;
  };
  progress: { done: number; total: number };
  settings: WorkflowSettings;
  /** One of auto-plan's current milestones (AI-546): the first open one with milestones in order. */
  current?: boolean;
}

/** The workflow of one milestone. Pure. */
export function milestoneWorkflow(m: MilestoneWorkflowInput, now: Date): Workflow {
  const { projectId, milestone } = m;
  const w = (s: WorkflowShape) => workflowFrom(MILESTONE_STEPS, s);
  if (milestone.done) {
    return w({
      current: "done",
      actor: "nobody",
      headline: "Done: every epic is Done.",
      done: true,
    });
  }
  if (milestone.status === "parked") {
    return w({
      current: "approve",
      actor: "nobody",
      headline: "Parked: nothing plans or builds. Approve it to resume.",
    });
  }
  if (milestone.status === "not_reviewed") {
    return w({
      current: "approve",
      actor: "andy",
      headline: "Not approved yet: nothing plans or builds.",
      action: { label: "Review and approve it", href: milestoneHref(projectId, milestone.id) },
      next: "Then plan its epics: Plan this change on Product proposes them with their tickets.",
    });
  }
  if (m.epics.length === 0) {
    // AI-959: the milestone interview is gone; Plan this change proposes epics and tickets.
    return w({
      current: "plan",
      actor: "andy",
      headline: "No epics yet.",
      action: { label: "Plan this change", href: `${projectPath(projectId)}/product` },
      next: "Edit Product or Architecture for it, then Plan this change proposes its epics and their tickets.",
    });
  }
  return w(milestoneBreakdownShape(m, now));
}

function milestoneBreakdownShape(m: MilestoneWorkflowInput, _now: Date): WorkflowShape {
  const { projectId } = m;
  const drafting = m.epics.filter((e) => e.drafting);
  const first = drafting
    .flatMap((e) => (e.drafting ? [e.drafting] : []))
    .sort((a, b) => (a.since ?? "").localeCompare(b.since ?? ""))[0];
  // An approval creating its tickets (`approving`) runs too: the epic has no tickets yet.
  const approving = m.epics.filter((e) => e.breakdown?.status === "approving" && !e.drafting);
  const creating: WorkflowRunning | null =
    approving.length > 0
      ? {
          label:
            approving.length === 1
              ? `Creating tickets from ${approving[0]?.key ?? "an epic"}'s approved draft`
              : `Creating tickets from ${approving.length} approved drafts`,
          since: null,
          href:
            approving.length === 1 && approving[0]
              ? ticketHref(projectId, approving[0].key, WORKFLOW_ANCHORS.breakdown)
              : null,
        }
      : null;
  const running: WorkflowRunning | null = first
    ? {
        label:
          drafting.length === 1
            ? `Claude is drafting tickets for ${drafting[0]?.key ?? "an epic"}`
            : `Claude is drafting tickets for ${drafting.length} epics`,
        since: first.since,
        href: drafting.length === 1 ? runHref(projectId, first.runId) : null,
      }
    : creating;
  const idle = (e: MilestoneEpicFact) => !e.drafting;
  const autoPlans = (e: MilestoneEpicFact) =>
    !!m.current && autoPlanWillDraft(m.settings, `breakdown:${e.id}`);
  const waiting = m.epics.filter((e) => e.breakdown?.status === "proposed");
  const questions = waiting.reduce(
    (q, e) => ({
      required: q.required + (e.questions?.required ?? 0),
      optional: q.optional + (e.questions?.optional ?? 0),
    }),
    { required: 0, optional: 0 },
  );
  const toAnswer = waiting.find((e) => idle(e) && (e.questions?.required ?? 0) > 0);
  const toApprove = waiting.find((e) => idle(e) && (e.questions?.required ?? 0) === 0);
  const empty = m.epics.filter((e) => !e.closed && e.tickets === 0 && !e.breakdown && idle(e));
  const emptyAll = m.epics.filter((e) => !e.closed && e.tickets === 0);
  const afterRun = first
    ? "When it finishes, its questions and draft show on the epic and in Needs-you."
    : "Then its tickets show on the epic.";
  const runningNote = running ? `${running.label}. ${afterRun}` : null;
  const breakdownHref = (key: string) => ticketHref(projectId, key, WORKFLOW_ANCHORS.breakdown);
  const more = (n: number, what: string) => (n > 1 ? ` (${n} ${what} in all)` : "");
  if (toAnswer?.questions) {
    const q = toAnswer.questions;
    return {
      current: "breakdown",
      actor: "andy",
      headline: `${toAnswer.key}'s draft waits on ${questionWords(q)}${more(waiting.length, "drafts wait")}.`,
      action: {
        label: `Answer ${workflowCount(q.required, "required question")} on ${toAnswer.key}`,
        href: breakdownHref(toAnswer.key),
      },
      questions,
      running,
      next:
        runningNote ?? "Answering the last required one redrafts it on its own; then you approve.",
    };
  }
  if (toApprove?.breakdown) {
    const n = toApprove.breakdown.proposal.tickets.length;
    return {
      current: "breakdown",
      actor: "andy",
      headline: `${toApprove.key}: ${workflowCount(n, "drafted ticket")} ready${more(waiting.length, "drafts wait")}.`,
      action: {
        label: `Approve ${toApprove.key}'s ${workflowCount(n, "ticket")}`,
        href: breakdownHref(toApprove.key),
      },
      questions,
      running,
      next: runningNote ?? approvalNext(m.settings, true),
    };
  }
  const e = empty.find((x) => !autoPlans(x));
  if (!e && empty.length > 0) {
    return {
      current: "breakdown",
      actor: "system",
      headline: `${workflowCount(emptyAll.length, "epic")} ${emptyAll.length === 1 ? "has" : "have"} no tickets yet: auto-plan drafts them.`,
      running,
      next: runningNote ?? AUTO_PLAN_NEXT,
    };
  }
  if (e) {
    return {
      current: "breakdown",
      actor: "andy",
      headline: `${workflowCount(emptyAll.length, "epic")} ${emptyAll.length === 1 ? "has" : "have"} no tickets yet.`,
      action: { label: `Draft tickets for ${e.key}`, href: breakdownHref(e.key) },
      running,
      next:
        runningNote ??
        "Claude drafts them in a few minutes, asks what it can't decide, and the draft waits for your approval.",
    };
  }
  if (running) {
    return {
      current: "breakdown",
      actor: "system",
      headline: `${running.label}.`,
      questions,
      running,
      next: `Nothing for you yet. ${afterRun}`,
    };
  }
  const c = m.counts;
  return buildingShape(
    milestoneHref(projectId, m.milestone.id, WORKFLOW_ANCHORS.epics),
    {
      total: m.progress.total,
      done: m.progress.done,
      needsYou: c.needsYou,
      active: c.inProgress + c.inReview,
    },
    m.settings,
  );
}
