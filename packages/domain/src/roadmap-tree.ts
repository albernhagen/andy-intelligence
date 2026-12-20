import {
  compareRanks,
  type BoardTicket,
  type Milestone,
  type Project,
  type Size,
  type Stage,
  type Ticket,
  type Workflow,
  type WorkflowActor,
} from "@andy/contracts";
import type { RoadmapWorkflowFacts } from "./roadmap";
import type { WorkflowSettings } from "./workflow";
import { boardTicketWorkflow, epicSubjectWorkflow } from "./workflow-ticket";
import { workViews } from "./work-views";

/**
 * The roadmap's Plan tree parts (AI-620): each epic's own tickets with their current step, and
 * the epic's strip, from the board tickets and facts the roadmap already read (`roadmap.ts`).
 */

/** Tickets listed under one epic (AI-620); past it the roadmap says `truncated` (they still count). */
export const MAX_ROADMAP_EPIC_TICKETS = 50;

const byRank = (a: Ticket, b: Ticket) => compareRanks(a.rank, b.rank);

/**
 * One of an epic's own tickets as the Plan tree lists it (AI-620): its current workflow step,
 * who moves it next and the strip's headline, from `boardTicketWorkflow`.
 */
export interface RoadmapTicket {
  key: string;
  title: string;
  stage: Stage;
  size: Size | null;
  step: { key: string; label: string };
  actor: WorkflowActor;
  headline: string;
  /** Waits on Andy: the board's Needs-you rule (ADR-0108). */
  needsYou: boolean;
}

/** What the roadmap's epic list adds to an epic's roll-up (AI-620). */
export interface RoadmapEpicTree {
  /** Its own non-epic tickets in rank order, not archived or Cancelled, at most 50. */
  tickets: RoadmapTicket[];
  /** Its workflow strip, as the ticket page and `status` show it; null when the facts weren't read. */
  workflow: Workflow | null;
}

/** What `entry` needs to give an epic its tickets' steps and its strip (AI-620). */
export interface TreeContext {
  projectId: string;
  milestones: readonly Milestone[];
  project: Pick<Project, "id"> & Partial<Pick<Project, "milestonesInOrder">>;
  deploys: boolean;
  settings: WorkflowSettings;
  facts: RoadmapWorkflowFacts | null;
  now: Date;
}

export /** An epic's own tickets with their steps, and its strip when the facts were read. */
function treeOf(
  epic: Ticket,
  tickets: readonly BoardTicket[],
  byId: ReadonlyMap<string, BoardTicket>,
  cut: { truncated: boolean },
  c: TreeContext,
): RoadmapEpicTree {
  const own = tickets
    .filter((t) => t.parentId === epic.id && t.type !== "epic" && !t.archived)
    .filter((t) => t.stage !== "cancelled")
    .sort(byRank);
  if (own.length > MAX_ROADMAP_EPIC_TICKETS) cut.truncated = true;
  const f = c.facts;
  return {
    tickets: own.slice(0, MAX_ROADMAP_EPIC_TICKETS).map((t) => {
      const w = boardTicketWorkflow(
        t,
        { projectId: c.projectId, tickets, deploys: c.deploys, settings: c.settings },
        c.now,
      );
      return {
        key: t.key,
        title: t.title,
        stage: t.stage,
        size: t.size ?? null,
        step: { key: w.current, label: stepLabel(w) },
        actor: w.actor,
        headline: w.headline,
        needsYou: workViews(t, byId).includes("needs-me"),
      };
    }),
    workflow: f
      ? epicSubjectWorkflow(
          epic,
          {
            project: c.project,
            tickets,
            milestones: c.milestones,
            runs: f.active.filter((r) => r.ticketId === epic.id),
            breakdown: f.breakdowns.find((b) => b.epicId === epic.id) ?? null,
            openIds: f.openQuestionIds,
            settings: c.settings,
          },
          c.now,
        )
      : null,
  };
}

/** The current step's words; Working names its sub-step (AI-910): "Working: Building". */
function stepLabel(w: Workflow): string {
  const step = w.steps.find((s) => s.key === w.current);
  if (!step) return w.current;
  return step.detail ? `${step.label}: ${step.detail}` : step.label;
}
