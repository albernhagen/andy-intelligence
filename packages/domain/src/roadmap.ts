import {
  MILESTONES_PER_PROJECT_MAX,
  WAITING_BREAKDOWNS_MAX,
  type EpicBreakdown,
  type Run,
  type Workflow,
  byMilestoneOrder,
  compareRanks,
  notFound,
  type BoardTicket,
  type CostTotals,
  type Milestone,
  type MilestoneCase,
  type MilestoneStatus,
  type MilestoneStore,
  type Project,
  type Size,
  type Stage,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { sumCostTotals } from "./cost";
import {
  NO_ESTIMATES,
  estimatesOrNone,
  remainingEstimate,
  sumRemaining,
  type CostEstimates,
  type EstimateModel,
  type EstimatePool,
  type RemainingEstimate,
} from "./cost-estimate";
import { epicChildren } from "./epic-rollup";
import { epicStateOf, type EpicState } from "./epic-state";
import { childGroup } from "./milestone-map";
import { milestoneAcceptRunning } from "./milestone-interview";
import { milestoneDone } from "./milestones";
import type { BoardSource } from "./work-list";
import { workViews } from "./work-views";
import {
  EPIC_DRAFT_STEPS,
  breakdownQuestionCounts,
  readWorkflowFacts,
  runningOf,
  workflowSettings,
  type WorkflowFactSources,
  type WorkflowSettings,
} from "./workflow";
import { treeOf, type RoadmapEpicTree, type TreeContext } from "./roadmap-tree";
import {
  interviewDraftFact,
  milestoneWorkflow,
  type MilestoneEpicFact,
} from "./workflow-milestone";

/**
 * The roadmap (AI-193: M4.25, ADR-0108 decisions 1 and 2): a project's top-level epics in rank
 * order, child epics nested one level, each with its outcome, "Done when" lines, a state, progress
 * and counts of open tickets. Computed on read, never stored; tickets are grouped as the
 * milestone map groups them (`childGroup`). Reads (ADR-0028): each project's board through the
 * board's read cache (ADR-0126), so an unchanged poll reads one version counter per project; no
 * per-ticket agent-task reads.
 *
 * Cost (AI-456, ADR-0183): each epic and milestone sums the stored cost totals its tickets carry
 * on the board read (`summary.cost`), so the roadmap adds no read of its own.
 *
 * Estimates (AI-457): each epic and milestone says what its unfinished tickets are likely to
 * cost still, from finished tickets of the same size (`cost-estimate.ts`); `estimates` is the
 * project's range per size. Other projects' boards are read only when a size has too few
 * finished tickets in this one, and only those the caller can read.
 *
 * Milestones (AI-305: M4.35, ADR-0131): the project's milestones in order, each with its status,
 * whether it is done (computed: approved, with every epic Done), progress and counts summed over
 * its epics, and its epics' keys; epics with no milestone are listed under `noMilestone`. One
 * milestone-list read per project, capped at 50 (ADR-0028). `epics` keeps its AI-193 shape.
 *
 * A milestone's case and effort (ADR-0149, AI-365): its stored case (or null) and its effort,
 * derived from the same tickets as its progress: how many and how many of each size.
 */

/** Projects one all-projects roadmap reads, first by key; past it the roadmap says `truncated`. */
export const MAX_ROADMAP_PROJECTS = 50;
/** Top-level epics one project's roadmap lists; past it the roadmap says `truncated`. */
export const MAX_ROADMAP_EPICS = 50;
/** Child epics listed under one epic; past it the roadmap says `truncated` (tickets still count). */
export const MAX_ROADMAP_CHILD_EPICS = 20;

/** An epic's state (ADR-0164): its stored stage, which follows its tickets. */
export type RoadmapState = EpicState;

export interface RoadmapCounts {
  /** Open tickets waiting on Andy: the board's Needs you rule (ADR-0108); overlaps the others. */
  needsYou: number;
  inReview: number;
  inProgress: number;
  /** Backlog or Ready with a blocker not yet Done. */
  blocked: number;
  /** Backlog or Ready with nothing blocking. */
  notStarted: number;
}

/**
 * Cost summed over tickets that aren't Cancelled (AI-456): paid dollars, subscription-equivalent
 * dollars (an estimate, not money spent), tokens, finished agent tasks and those with unknown
 * cost. `partial`: some tickets' totals could not be read, so the sums may be low.
 */
export type RoadmapCost = CostTotals & { partial: boolean };

interface RoadmapEpicFields {
  key: string;
  title: string;
  /** What is true when it is done (AI-186); null until someone writes one. */
  outcome: string | null;
  /** Its acceptance criteria, shown as "Done when" on epics. */
  doneWhen: string[];
  stage: Stage;
  state: RoadmapState;
  /** Done tickets of all tickets that aren't Cancelled, child epics' tickets included. */
  progress: { done: number; total: number };
  counts: RoadmapCounts;
  /** Summed over the same tickets as `progress`. */
  cost: RoadmapCost;
  /** What its unfinished tickets are likely to cost still (AI-457). */
  estimate: RemainingEstimate;
}

/** A child epic: nested one level only, so it never has children of its own. */
export interface RoadmapChildEpic extends RoadmapEpicFields, RoadmapEpicTree {
  children: [];
}

export interface RoadmapEpic extends RoadmapEpicFields, RoadmapEpicTree {
  /** Child epics, not archived or Cancelled, in rank order; their tickets count here too. */
  children: RoadmapChildEpic[];
}

export interface RoadmapMilestone {
  id: string;
  name: string;
  outcome: string;
  order: number;
  /** As stored: `not_reviewed`, `approved` or `parked` (screens dim parked ones). */
  status: MilestoneStatus;
  /** Computed, never stored: approved, with at least one epic and every epic Done. */
  done: boolean;
  /** Summed over its epics (child epics' tickets included). */
  progress: { done: number; total: number };
  counts: RoadmapCounts;
  /** Summed over its epics (AI-456). */
  cost: RoadmapCost;
  /** What its epics' unfinished tickets are likely to cost still (AI-457). */
  estimate: RemainingEstimate;
  /** Its top-level epics' keys in rank order; each is in `epics` unless that list was cut. */
  epicKeys: string[];
  /** Why it is worth building (ADR-0149), or null when nobody wrote one. */
  case: MilestoneCase | null;
  /** Its spec from an accepted interview (AI-452), markdown as written by Claude; null: none. */
  spec: string | null;
  /** Derived, never stored (ADR-0149): its tickets that aren't Cancelled, and their sizes. */
  effort: RoadmapEffort;
  /** Derived (AI-453): the one step that moves it on through its interview with Claude, or null. */
  nextStep: MilestoneNextStep | null;
  /**
   * Derived (AI-536): its workflow strip: steps, the current one, who acts next, what runs now
   * (drafting turns and tasks, with since when), open questions and Andy's one next move. Null
   * when the facts it needs (runs, breakdowns, questions) weren't read.
   */
  workflow: Workflow | null;
}

/**
 * What the roadmap reads once per project for the workflow strips (AI-536): its runs in flight,
 * its waiting epic breakdowns and the ids of its open questions.
 */
export interface RoadmapWorkflowFacts {
  active: readonly Run[];
  breakdowns: readonly EpicBreakdown[];
  openQuestionIds: ReadonlySet<string>;
}

/**
 * A milestone's next step (AI-453), so the roadmap and its page lead into the interview
 * (ADR-0181, ADR-0182). Null when there is none: not approved, done, chat off or not known, or
 * it has epics while another milestone's interview is under way.
 */
export type MilestoneNextStep =
  /** Approved, no epics, chat on, no interview in the project: start its interview. */
  | { kind: "start_interview" }
  /**
   * Its interview is under way: reopen it. `proposal`: epics wait for Andy's accept.
   * `accepting`: an accept started and hasn't finished.
   */
  | { kind: "continue_interview"; proposal: boolean; accepting: boolean }
  /**
   * Approved, has epics, chat on, no interview in the project (AI-517): its interview can still
   * refine it, asking questions and proposing only the epics and stories it lacks.
   */
  | { kind: "refine_interview" }
  /** Approved, no epics, and another milestone's interview is under way (one per project). */
  | { kind: "interview_busy"; milestoneId: string; name: string }
  /** Approved, no epics, chat off: why; add an epic and break it down with the agent task instead. */
  | { kind: "chat_off"; reason: string };

/** Whether the project's chat is on, as the roadmap needs it; null: not known (no next step from it). */
export type RoadmapChat = { on: true } | { on: false; reason: string } | null;

/** The next step for one milestone row. Pure. */
export function milestoneNextStep(
  m: Pick<RoadmapMilestone, "id" | "status" | "done" | "epicKeys">,
  interview: Project["milestoneInterview"],
  names: ReadonlyMap<string, string>,
  chat: RoadmapChat,
): MilestoneNextStep | null {
  if (m.status !== "approved" || m.done) return null;
  if (interview?.milestoneId === m.id) {
    return {
      kind: "continue_interview",
      proposal: (interview.draft?.proposal.epics.length ?? 0) > 0,
      accepting: interview.accept !== null,
    };
  }
  if (m.epicKeys.length > 0) return !interview && chat?.on ? { kind: "refine_interview" } : null;
  if (interview) {
    return {
      kind: "interview_busy",
      milestoneId: interview.milestoneId,
      name: names.get(interview.milestoneId) ?? "another milestone",
    };
  }
  if (!chat) return null;
  return chat.on ? { kind: "start_interview" } : { kind: "chat_off", reason: chat.reason };
}

/** A milestone's effort: its tickets (not epics, not Cancelled) and how many of each size. */
export interface RoadmapEffort {
  tickets: number;
  sizes: Record<Size, number> & { unsized: number };
}

export { MAX_ROADMAP_EPIC_TICKETS } from "./roadmap-tree";

export interface ProjectRoadmap {
  projectId: string;
  projectKey: string;
  projectName: string;
  /** The project's milestones in roadmap order (`byMilestoneOrder`). */
  milestones: RoadmapMilestone[];
  /**
   * Keys of top-level epics with no milestone, in rank order. An epic naming a milestone that
   * isn't listed is here only when the list wasn't cut; past the cap it is left out (`truncated`).
   */
  noMilestone: string[];
  epics: RoadmapEpic[];
  /**
   * What a ticket of each size is likely to cost (AI-457): the middle half of what finished
   * tickets of that size did cost, at API prices; null with too few of them.
   */
  estimates: EstimateModel;
  /**
   * Something was left out: top-level or child epics (`MAX_ROADMAP_EPICS`,
   * `MAX_ROADMAP_CHILD_EPICS`), or milestones past `MILESTONES_PER_PROJECT_MAX`.
   */
  truncated: boolean;
}

export interface Roadmap {
  projects: ProjectRoadmap[];
  /** More readable projects than `MAX_ROADMAP_PROJECTS`. */
  truncated: boolean;
}

const byRank = (a: Ticket, b: Ticket) => compareRanks(a.rank, b.rank);
const listed = (t: Ticket) => t.type === "epic" && !t.archived && t.stage !== "cancelled";

/**
 * The tickets under an epic: its non-epic children, then those of its child epics at any depth
 * (not archived or Cancelled). A parent cycle is read once.
 */
function ticketsUnder(epic: Ticket, tickets: readonly Ticket[], seen = new Set<string>()) {
  seen.add(epic.id);
  const under = epicChildren(epic, tickets).filter((c) => c.type !== "epic");
  for (const sub of tickets) {
    if (sub.parentId === epic.id && listed(sub) && !seen.has(sub.id)) {
      under.push(...ticketsUnder(sub, tickets, seen));
    }
  }
  return under;
}

/**
 * The epic's state, read from its stage: the stage follows its tickets (ADR-0164), so the
 * roadmap, the milestone page, the board, `status` and `milestone_map` all say the same.
 */
export function roadmapState(epic: Pick<Ticket, "stage">): RoadmapState {
  return epicStateOf(epic.stage);
}

function fields(
  epic: Ticket,
  tickets: readonly BoardTicket[],
  byId: ReadonlyMap<string, BoardTicket>,
  model: EstimateModel,
): RoadmapEpicFields {
  const under = ticketsUnder(epic, tickets);
  const counts: RoadmapCounts = {
    needsYou: 0,
    inReview: 0,
    inProgress: 0,
    blocked: 0,
    notStarted: 0,
  };
  let done = 0;
  let total = 0;
  const costs: CostTotals[] = [];
  let partial = false;
  for (const s of under) {
    const group = childGroup(s);
    if (group === "cancelled") continue;
    total += 1;
    const summary = byId.get(s.id)?.summary;
    if (summary?.cost) costs.push(summary.cost);
    if (summary?.costMissing) partial = true;
    if (group === "done") {
      done += 1;
      continue;
    }
    counts[group] += 1;
    const ticket = byId.get(s.id);
    if (ticket && workViews(ticket, byId).includes("needs-me")) counts.needsYou += 1;
  }
  return {
    key: epic.key,
    title: epic.title,
    outcome: epic.outcome,
    doneWhen: epic.acceptanceCriteria,
    stage: epic.stage,
    state: roadmapState(epic),
    progress: { done, total },
    counts,
    cost: { ...sumCostTotals(costs), partial },
    estimate: remainingEstimate(
      under.flatMap((s) => byId.get(s.id) ?? []),
      model,
    ),
  };
}

function entry(
  epic: Ticket,
  tickets: readonly BoardTicket[],
  byId: ReadonlyMap<string, BoardTicket>,
  cut: { truncated: boolean },
  model: EstimateModel,
  tree: TreeContext,
): RoadmapEpic {
  const subs = tickets.filter((t) => t.parentId === epic.id && listed(t)).sort(byRank);
  if (subs.length > MAX_ROADMAP_CHILD_EPICS) cut.truncated = true;
  return {
    ...fields(epic, tickets, byId, model),
    ...treeOf(epic, tickets, byId, cut, tree),
    children: subs.slice(0, MAX_ROADMAP_CHILD_EPICS).map((sub) => ({
      ...fields(sub, tickets, byId, model),
      ...treeOf(sub, tickets, byId, cut, tree),
      children: [],
    })),
  };
}

const sum = (a: RoadmapCounts, b: RoadmapCounts): RoadmapCounts => ({
  needsYou: a.needsYou + b.needsYou,
  inReview: a.inReview + b.inReview,
  inProgress: a.inProgress + b.inProgress,
  blocked: a.blocked + b.blocked,
  notStarted: a.notStarted + b.notStarted,
});
const NO_COUNTS: RoadmapCounts = {
  needsYou: 0,
  inReview: 0,
  inProgress: 0,
  blocked: 0,
  notStarted: 0,
};

/** Ticket count and size tally over `tickets`, Cancelled ones left out. */
export function effortOf(tickets: readonly Pick<Ticket, "stage" | "size">[]): RoadmapEffort {
  const sizes = { S: 0, M: 0, L: 0, unsized: 0 };
  let count = 0;
  for (const t of tickets) {
    if (t.stage === "cancelled") continue;
    count += 1;
    sizes[t.size ?? "unsized"] += 1;
  }
  return { tickets: count, sizes };
}

/** A milestone's row: its epics' roll-ups summed, and done when approved with every epic Done. */
function milestoneEntry(
  m: Milestone,
  epics: readonly RoadmapEpicFields[],
  tickets: readonly Pick<Ticket, "stage" | "size">[],
): RoadmapMilestone {
  return {
    id: m.id,
    name: m.name,
    outcome: m.outcome,
    order: m.order,
    status: m.status,
    done: milestoneDone(m, epics),
    progress: {
      done: epics.reduce((n, e) => n + e.progress.done, 0),
      total: epics.reduce((n, e) => n + e.progress.total, 0),
    },
    counts: epics.reduce((c, e) => sum(c, e.counts), NO_COUNTS),
    cost: {
      ...sumCostTotals(epics.map((e) => e.cost)),
      partial: epics.some((e) => e.cost.partial),
    },
    estimate: sumRemaining(epics.map((e) => e.estimate)),
    epicKeys: epics.map((e) => e.key),
    case: m.case ?? null,
    spec: m.spec ?? null,
    effort: effortOf(tickets),
    nextStep: null,
    workflow: null,
  };
}

/**
 * One project's roadmap from its board tickets and milestones. Pure. Top-level epics have no
 * parent, aren't archived and aren't Cancelled; Done ones stay. An epic belongs to the milestone
 * its `milestoneId` names (only top-level epics hold one, ADR-0131).
 */
export function buildRoadmap(
  project: Pick<Project, "id" | "key" | "name"> & Partial<Pick<Project, RoadmapProjectField>>,
  tickets: readonly BoardTicket[],
  milestones: readonly Milestone[] = [],
  /** Whether the project's chat is on (AI-453); null: not known, so no step depends on it. */
  chat: RoadmapChat = null,
  /** Each size's cost range (AI-457); without it nothing is estimated. */
  model: EstimateModel = NO_ESTIMATES,
  /** Runs, breakdowns and open questions for the workflow strips (AI-536); null: no strips. */
  facts: RoadmapWorkflowFacts | null = null,
  now: Date = new Date(),
): ProjectRoadmap {
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const top = tickets.filter((t) => listed(t) && t.parentId === null).sort(byRank);
  const cut = { truncated: top.length > MAX_ROADMAP_EPICS };
  // AI-620: a waiting-breakdown read at its cap may have left drafts out, so no epic strips then.
  const tree: TreeContext = {
    projectId: project.id,
    milestones,
    project,
    deploys: (project.deployKind ?? "none") !== "none",
    settings: settingsOf(project, now),
    facts: facts && facts.breakdowns.length < WAITING_BREAKDOWNS_MAX ? facts : null,
    now,
  };
  const epics = top
    .slice(0, MAX_ROADMAP_EPICS)
    .map((e) => entry(e, tickets, byId, cut, model, tree));
  const ordered = [...milestones].sort(byMilestoneOrder);
  const known = new Set(ordered.map((m) => m.id));
  const names = new Map(ordered.map((m) => [m.id, m.name]));
  // A list at the store's cap may have been cut: an epic naming an unlisted milestone may belong
  // to one past it, so it isn't called "no milestone" and the roadmap says it is partial.
  const listCut = milestones.length >= MILESTONES_PER_PROJECT_MAX;
  const unlisted = (e: Ticket) => e.milestoneId !== null && !known.has(e.milestoneId);
  // Every top-level epic counts in its milestone, even one past the `epics` cap.
  const rolled = top.map((e) => ({
    epic: e,
    fields: fields(e, tickets, byId, model),
    under: ticketsUnder(e, tickets),
  }));
  const rows = ordered.map((m) => {
    const own = rolled.filter((r) => r.epic.milestoneId === m.id);
    const row = milestoneEntry(
      m,
      own.map((r) => r.fields),
      own.flatMap((r) => r.under),
    );
    return { own, row };
  });
  // Auto-plan's current milestones (AI-546, `currentMilestones`): the first open one in order.
  const open = rows.filter(({ row }) => row.status === "approved" && !row.done);
  const firstOpen = open[0]?.row.id;
  const isCurrent = (id: string) =>
    project.milestonesInOrder ? id === firstOpen : open.some(({ row }) => row.id === id);
  return {
    projectId: project.id,
    projectKey: project.key,
    projectName: project.name,
    milestones: rows.map(({ own, row }) => {
      const withStep = {
        ...row,
        nextStep: milestoneNextStep(row, project.milestoneInterview ?? null, names, chat),
      };
      // A waiting-breakdown read at its cap may have left drafts out: an epic missing from it
      // would read as "Draft tickets", so no strip rather than a wrong move.
      return facts && facts.breakdowns.length < WAITING_BREAKDOWNS_MAX
        ? {
            ...withStep,
            workflow: workflowOf(project, withStep, own, facts, {
              names,
              chat,
              now,
              current: isCurrent(row.id),
            }),
          }
        : withStep;
    }),
    noMilestone: top
      .filter((e) => e.milestoneId === null || (unlisted(e) && !listCut))
      .map((e) => e.key),
    epics,
    estimates: model,
    truncated: cut.truncated || (listCut && top.some(unlisted)),
  };
}

/** The project settings a roadmap's workflow strips read. */
type RoadmapProjectField =
  | "deployKind"
  | "milestoneInterview"
  | "autoRefine"
  | "autoBuild"
  | "mergeMode"
  | "milestonesInOrder"
  | "autoPlan"
  | "autoPlanState";

/** The project's automation settings, as every strip on the roadmap reads them. */
const settingsOf = (
  project: Partial<Pick<Project, RoadmapProjectField>>,
  now: Date,
): WorkflowSettings =>
  workflowSettings(
    {
      autoRefine: project.autoRefine ?? true,
      autoBuild: project.autoBuild ?? false,
      mergeMode: project.mergeMode ?? null,
      autoPlan: project.autoPlan,
      autoPlanState: project.autoPlanState,
    },
    now,
  );

const NO_FACTS: RoadmapWorkflowFacts = { active: [], breakdowns: [], openQuestionIds: new Set() };

/** A milestone's workflow strip from the roadmap's own roll-ups and the project's facts. */
function workflowOf(
  project: Pick<Project, "id"> & Partial<Pick<Project, RoadmapProjectField>>,
  row: RoadmapMilestone,
  own: readonly { epic: Ticket; fields: RoadmapEpicFields }[],
  facts: RoadmapWorkflowFacts,
  {
    names,
    chat,
    now,
    current,
  }: { names: ReadonlyMap<string, string>; chat: RoadmapChat; now: Date; current: boolean },
): Workflow {
  const epics: MilestoneEpicFact[] = own.map(({ epic, fields }) => {
    const breakdown = facts.breakdowns.find((b) => b.epicId === epic.id) ?? null;
    return {
      id: epic.id,
      key: epic.key,
      closed: epic.stage === "done" || epic.stage === "cancelled",
      tickets: fields.progress.total,
      breakdown,
      questions: breakdown ? breakdownQuestionCounts(breakdown, facts.openQuestionIds) : null,
      drafting: runningOf(
        facts.active.filter((r) => r.ticketId === epic.id),
        EPIC_DRAFT_STEPS,
        now,
      ),
    };
  });
  const iv = project.milestoneInterview ?? null;
  return milestoneWorkflow(
    {
      projectId: project.id,
      milestone: { id: row.id, name: row.name, status: row.status, done: row.done },
      epics,
      counts: row.counts,
      progress: row.progress,
      interview: !iv
        ? null
        : iv.milestoneId === row.id
          ? {
              kind: "mine",
              draft: interviewDraftFact(iv.draft),
              turn: runningOf(facts.active, ["milestone-chat"], now),
              accepting: milestoneAcceptRunning(iv.accept, now),
            }
          : {
              kind: "other",
              milestoneId: iv.milestoneId,
              name: names.get(iv.milestoneId) ?? "another milestone",
            },
      chat,
      settings: settingsOf(project, now),
      current,
    },
    now,
  );
}

/** Reads roadmaps: one project's, or every readable project's (first 50 by key). */
export class RoadmapReader {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "listProjects">,
    private readonly board: BoardSource,
    /** AI-305: one list read per project; without it every epic is under `noMilestone`. */
    private readonly milestones: Pick<MilestoneStore, "list"> | null = null,
    /**
     * AI-453: whether a project's milestone interview can run now, and why not. Asked only for
     * a project with an approved milestone that has no epics and no interview under way.
     */
    private readonly chatStatus: ((projectId: string) => Promise<RoadmapChat>) | null = null,
    /** AI-457: each size's cost range; without it nothing is estimated. */
    private readonly estimates: Pick<CostEstimates, "pool"> | null = null,
    /**
     * AI-536: a project's runs in flight, waiting breakdowns and open questions, for the workflow
     * strips; read only for a project with an approved milestone that isn't done.
     */
    private readonly workflowSources: WorkflowFactSources | null = null,
  ) {}

  /** A failed read costs the estimates, never the roadmap (logged). */
  private modelOf(
    projectId: string,
    tickets: readonly BoardTicket[],
    pool: EstimatePool | null,
  ): Promise<EstimateModel> {
    if (!pool) return Promise.resolve(NO_ESTIMATES);
    return estimatesOrNone(pool.model(projectId, tickets), "roadmap", projectId);
  }

  private poolFor(canRead: (projectId: string) => Promise<boolean>): EstimatePool | null {
    return this.estimates ? this.estimates.pool(canRead) : null;
  }

  /** The project's roadmap, with the chat-dependent next steps filled in when any row needs one. */
  private async build(
    project: Project,
    tickets: readonly BoardTicket[],
    milestones: readonly Milestone[],
    pool: EstimatePool | null,
  ): Promise<ProjectRoadmap> {
    const model = await this.modelOf(project.id, tickets, pool);
    const roadmap = buildRoadmap(project, tickets, milestones, null, model);
    const open = roadmap.milestones.some((m) => m.status === "approved" && !m.done);
    const asks = this.chatStatus && !project.milestoneInterview && open;
    // A failed read costs the hint or the strips, never the roadmap.
    const [chat, facts] = await Promise.all([
      asks ? this.chatStatus!(project.id).catch(() => null) : Promise.resolve(null),
      // Only a milestone being planned or built needs them; the others' strips need none.
      !this.workflowSources
        ? Promise.resolve(null)
        : open
          ? readWorkflowFacts(this.workflowSources, project.id).catch(() => null)
          : Promise.resolve(NO_FACTS),
    ]);
    if (!chat && !facts) return roadmap;
    return buildRoadmap(project, tickets, milestones, chat, model, facts);
  }

  private async milestonesOf(projectId: string): Promise<Milestone[]> {
    return this.milestones ? this.milestones.list(projectId) : [];
  }

  /**
   * `canRead` says which other projects' finished tickets may shape this one's estimates
   * (AI-457); without it only the project's own do.
   */
  async project(
    projectId: string,
    canRead: (projectId: string) => Promise<boolean> = async () => false,
  ): Promise<ProjectRoadmap> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw notFound("project", projectId);
    const [tickets, milestones] = await Promise.all([
      this.board.tickets(projectId),
      this.milestonesOf(projectId),
    ]);
    return this.build(project, tickets, milestones, this.poolFor(canRead));
  }

  /**
   * `canRead` leaves out projects the caller may not read, before the project cap. `estimates`
   * false skips the cost ranges (a count needs none, AI-539), and the boards they read.
   */
  async all(
    canRead: (projectId: string) => Promise<boolean>,
    { estimates = true }: { estimates?: boolean } = {},
  ): Promise<Roadmap> {
    const all = [...(await this.tracker.listProjects())].sort((a, b) => a.key.localeCompare(b.key));
    const allowed = await Promise.all(all.map((p) => canRead(p.id)));
    const readable = all.filter((_, i) => allowed[i]);
    const projects = readable.slice(0, MAX_ROADMAP_PROJECTS);
    const [boards, milestones] = await Promise.all([
      Promise.all(projects.map((p) => this.board.tickets(p.id))),
      Promise.all(projects.map((p) => this.milestonesOf(p.id))),
    ]);
    // One pool for every project: the other projects' boards are read once, not once each.
    const pool = estimates ? this.poolFor(canRead) : null;
    return {
      projects: await Promise.all(
        projects.map((p, i) => this.build(p, boards[i]!, milestones[i]!, pool)),
      ),
      truncated: readable.length > MAX_ROADMAP_PROJECTS,
    };
  }
}
