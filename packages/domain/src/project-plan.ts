import {
  DRAFT_QUESTION_LIMITS,
  DraftAnswerRequest,
  ProjectPlanDecision,
  ProjectPlanProposal,
  WorkTrackerError,
  type DraftAnswer,
  type EventActor,
  type PlanChat,
  type PlannedMilestone,
  type Project,
  type ProjectPlan,
  type Run,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { plainAnswer } from "./brief";
import { DomainError } from "./errors";
import type { MilestoneService } from "./milestone-service";
import { requireCan, requireOwnAgentTask } from "./permissions";
import type { TicketService } from "./tickets";

/**
 * Project planning (AI-108, AI-65: Project planning baked into the flow). A plan is the
 * plan-project procedure's result (`platform/procedures/plan-project.md`), stored on the project
 * as a proposal; no ticket exists until Andy approves it. Approval creates one epic per
 * milestone, in order, titled `M<N>: <title>` (ADR-0060); a rejection records his reason and
 * creates nothing. The result comes from a plan-project agent task (AI-134, `proposeFromRun`) or
 * the owner submits it through the API or MCP. Re-planning an approved project is not built.
 *
 * Milestones (ADR-0149, AI-365): with a milestone service, approval also creates one milestone
 * per planned milestone (named like its epic, its goal as the outcome, its case) and attaches the
 * epic to it. Created approved (Andy, 2026-11-23): approving the plan approves its milestones, so
 * nothing is held. Both writes are logged in the project's change log like any milestone change.
 *
 * Questions (AI-486, ADR-0191): a draft may ask Andy up to 10 open decisions, each required or
 * optional, stored on the plan (it has no ticket to ask on) and shown with it in Needs-you. The
 * plan uses each recommendation, so it can be approved as is. Answering the last required one (or,
 * with none required, the last one) makes a redraft due (`answer`); the caller starts it. A
 * waiting plan with an answer and no required question open may be redrafted by hand too.
 */

export interface WaitingPlan {
  projectId: string;
  key: string;
  name: string;
  plan: ProjectPlan;
}

export class ProjectPlanService {
  private readonly deciding = new Set<string>();

  constructor(
    private readonly tracker: WorkTracker,
    private readonly tickets: Pick<TicketService, "create">,
    private readonly now: () => Date,
    /** Told when a plan starts waiting for Andy (the Needs-you email); must not throw. */
    private readonly onProposed: (
      projectId: string,
      plan: ProjectPlan,
    ) => Promise<void> = async () => {},
    /** ADR-0149: creates a milestone per approved planned milestone; absent: epics only. */
    private readonly milestones: Pick<
      MilestoneService,
      "list" | "create" | "setEpicMilestone"
    > | null = null,
    /** AI-494: told once a plan is approved (the architecture PR); must not throw or wait. */
    private readonly onApproved: (projectId: string, actor: EventActor) => void = () => {},
  ) {}

  async get(projectId: string): Promise<ProjectPlan | null> {
    return (await this.project(projectId)).projectPlan;
  }

  /** Stores a proposal for Andy. One waits at a time; an approved plan isn't replaced. */
  async propose(projectId: string, input: unknown, actor: EventActor): Promise<ProjectPlan> {
    requireCan(actor, "start_run", projectId);
    return this.store(projectId, input, actor);
  }

  /**
   * A plan-project agent task's result (AI-134): the same check and storage as `propose`, under
   * the agent path's own rule. A replayed report finds its own proposal and records nothing.
   */
  async proposeFromRun(run: Run, output: unknown): Promise<ProjectPlan> {
    const actor = requireOwnAgentTask(run, "plan-project");
    const current = (await this.project(run.projectId)).projectPlan;
    if (current?.proposedBy === actor) return current;
    return this.store(run.projectId, output, actor, run.createdAt ?? undefined);
  }

  /**
   * `since`: when the redraft that produced `input` started; answers given after it missed its
   * prompt and are carried into the new plan. Absent: a plain submission, nothing is carried.
   */
  private async store(
    projectId: string,
    input: unknown,
    actor: EventActor,
    since?: string,
  ): Promise<ProjectPlan> {
    const parsed = ProjectPlanProposal.parse(input);
    const project = await this.project(projectId);
    const current = project.projectPlan?.status;
    // AI-486: a redraft replaces a waiting plan once it has an answer and no required one is open.
    const redraft = project.projectPlan !== null && planRedraftable(project.projectPlan);
    if ((current === "proposed" && !redraft) || current === "approving") {
      throw new DomainError(
        "not_acceptable",
        `project ${project.key} already has a plan waiting for Andy: approve or reject it, or answer its required questions first`,
      );
    }
    if (current === "approved") {
      throw new DomainError(
        "not_acceptable",
        `project ${project.key} already has an approved plan`,
      );
    }
    const { proposal, answers } = carryLateAnswers(parsed, project.projectPlan, since);
    const plan: ProjectPlan = {
      status: "proposed",
      proposal,
      proposedBy: actor,
      proposedAt: this.now().toISOString(),
      decidedBy: null,
      decidedAt: null,
      reason: null,
      epicIds: [],
      answers,
    };
    await this.tracker.updateProject(projectId, { projectPlan: plan });
    log("project plan proposed", { projectId, milestones: proposal.milestones.length });
    await this.onProposed(projectId, plan);
    return plan;
  }

  /**
   * A plan chat turn's result (AI-432, ADR-0179): stores the conversation and, when Claude handed
   * back a plan that passed its check, that plan as the proposal, replacing one that waits or was
   * rejected. Andy is on the screen, so no Needs-you email goes out. Written only while the stored
   * conversation is the one the turn started from (`expectedRev`; null: none stored) and the plan
   * isn't being approved or approved: else nothing is written and `stored` is false. The check
   * and the write are two steps, so two writes within milliseconds could still cross.
   */
  async recordChatTurn(
    projectId: string,
    expectedRev: string | null,
    chat: PlanChat | null,
    proposal: ProjectPlanProposal | null,
    actor: EventActor,
    /** When the turn started: answers given after it missed its prompt and are carried (AI-486). */
    since?: string,
  ): Promise<{ stored: boolean; plan: ProjectPlan | null }> {
    requireCan(actor, "decide_plan", projectId);
    const project = await this.project(projectId);
    const rev = project.planChat ? project.planChat.rev : null;
    if (rev !== expectedRev || planChatRefusal(project.projectPlan) !== null) {
      return { stored: false, plan: project.projectPlan };
    }
    const carried = proposal
      ? carryLateAnswers(ProjectPlanProposal.parse(proposal), project.projectPlan, since)
      : null;
    const plan: ProjectPlan | null = carried
      ? {
          status: "proposed",
          proposal: carried.proposal,
          proposedBy: actor,
          proposedAt: this.now().toISOString(),
          decidedBy: null,
          decidedAt: null,
          reason: null,
          epicIds: [],
          answers: carried.answers,
        }
      : null;
    await this.tracker.updateProject(projectId, {
      planChat: chat,
      ...(plan ? { projectPlan: plan } : {}),
    });
    if (plan) {
      log("project plan proposed from chat", {
        projectId,
        milestones: plan.proposal.milestones.length,
      });
    }
    return { stored: true, plan: plan ?? project.projectPlan };
  }

  /**
   * Andy answers one of the waiting plan's questions (AI-486), by its 0-based index; a second
   * answer to the same question replaces the first. `redraftDue`: this answer settled the last open
   * decision, so the caller starts a redraft with every answer (`PlanRedraft` in the API). Refused
   * unless the plan waits (`proposed`) and has that question.
   */
  async answer(
    projectId: string,
    input: DraftAnswerRequest,
    actor: EventActor,
  ): Promise<{ plan: ProjectPlan; redraftDue: boolean }> {
    requireCan(actor, "decide_plan", projectId);
    const parsed = DraftAnswerRequest.parse(input);
    // An answer and a decision on the same plan never interleave in this instance, so an answer
    // can't write a stale `proposed` plan over an approval (across instances: check then write,
    // as for chat turns).
    if (this.deciding.has(projectId)) {
      throw new DomainError("plan_not_decidable", `a decision on ${projectId}'s plan is running`);
    }
    this.deciding.add(projectId);
    try {
      return await this.answerOnce(projectId, parsed, actor);
    } finally {
      this.deciding.delete(projectId);
    }
  }

  private async answerOnce(
    projectId: string,
    { draftedAt, question, answer }: DraftAnswerRequest,
    actor: EventActor,
  ): Promise<{ plan: ProjectPlan; redraftDue: boolean }> {
    const project = await this.project(projectId);
    const plan = project.projectPlan;
    if (plan?.status !== "proposed") {
      throw new DomainError(
        "plan_not_decidable",
        `project ${project.key} has no plan waiting for answers`,
      );
    }
    if (plan.proposedAt !== draftedAt) {
      throw new DomainError(
        "not_acceptable",
        "the plan was redrafted since you read it: read it again and answer its questions",
      );
    }
    if (question >= plan.proposal.questions.length) {
      throw new DomainError(
        "not_acceptable",
        `the plan has ${plan.proposal.questions.length} question(s); there is no question ${question + 1}`,
      );
    }
    const entry: DraftAnswer = {
      question,
      answer,
      answeredBy: actor,
      answeredAt: this.now().toISOString(),
    };
    const next: ProjectPlan = {
      ...plan,
      answers: [...plan.answers.filter((a) => a.question !== question), entry].sort(
        (a, b) => a.question - b.question,
      ),
    };
    await this.tracker.updateProject(projectId, { projectPlan: next });
    log("project plan question answered", { projectId, question });
    return {
      plan: next,
      redraftDue: draftRedraftDue(next.proposal.questions, next.answers, question),
    };
  }

  /** Starts the plan chat over: the conversation goes; the plan stays (AI-432). Owner only. */
  async clearChat(projectId: string, actor: EventActor): Promise<void> {
    requireCan(actor, "decide_plan", projectId);
    const project = await this.project(projectId);
    if (project.planChat) await this.tracker.updateProject(projectId, { planChat: null });
  }

  /**
   * Approves (one epic per milestone, in order) or rejects with a reason (nothing created).
   * Approval is resumable: the plan is `approving` while its epics are created and records each
   * epic as it lands, so if a create fails, approving again carries on from the next milestone
   * instead of starting over. A rejection is only possible before approval starts.
   */
  async decide(
    projectId: string,
    input: ProjectPlanDecision,
    actor: EventActor,
  ): Promise<{ plan: ProjectPlan; epics: Ticket[] }> {
    requireCan(actor, "decide_plan", projectId);
    const decision = ProjectPlanDecision.parse(input);
    // One decision per project at a time in this instance (a double click, two tabs).
    if (this.deciding.has(projectId)) {
      throw new DomainError("plan_not_decidable", `a decision on ${projectId}'s plan is running`);
    }
    this.deciding.add(projectId);
    try {
      return await this.decideOnce(projectId, decision, actor);
    } finally {
      this.deciding.delete(projectId);
    }
  }

  private async decideOnce(
    projectId: string,
    decision: ProjectPlanDecision,
    actor: EventActor,
  ): Promise<{ plan: ProjectPlan; epics: Ticket[] }> {
    const project = await this.project(projectId);
    const plan = project.projectPlan;
    const resumable = plan?.status === "approving" && decision.decision === "approved";
    if (!plan || (plan.status !== "proposed" && !resumable)) {
      throw new DomainError("plan_not_decidable", `project ${project.key} has no plan to decide`);
    }
    if (decision.decision === "rejected") {
      const rejected: ProjectPlan = {
        ...plan,
        status: "rejected",
        reason: decision.reason,
        decidedBy: actor,
        decidedAt: this.now().toISOString(),
      };
      // The conversation ends with the decision (AI-432), so a turn still running is dropped.
      await this.tracker.updateProject(projectId, { projectPlan: rejected, planChat: null });
      log("project plan rejected", { projectId });
      return { plan: rejected, epics: [] };
    }
    let current: ProjectPlan =
      plan.status === "approving"
        ? plan
        : { ...plan, status: "approving", decidedBy: actor, decidedAt: this.now().toISOString() };
    if (plan.status !== "approving") {
      await this.tracker.updateProject(projectId, { projectPlan: current, planChat: null });
    }
    const epics: Ticket[] = [];
    // An epic created by an earlier attempt that failed before recording it is found by its
    // title and body (fixed per milestone) and recorded instead of created again.
    const existing =
      current.epicIds.length < plan.proposal.milestones.length
        ? (await this.tracker.listTickets(projectId)).filter(
            (t) => t.type === "epic" && !t.archived,
          )
        : [];
    // Likewise a milestone an earlier attempt created is found by its name and outcome.
    const existingMilestones =
      this.milestones && current.epicIds.length < plan.proposal.milestones.length
        ? await this.milestones.list(projectId)
        : [];
    for (const [i, milestone] of plan.proposal.milestones.entries()) {
      if (i < current.epicIds.length) continue;
      const title = `M${i + 1}: ${plainAnswer(milestone.title)}`;
      const body = epicBody(milestone);
      const found = existing.find(
        (t) => t.title === title && t.body === body && !current.epicIds.includes(t.id),
      );
      const epic =
        found ??
        (await this.tickets.create(
          projectId,
          {
            type: "epic",
            title,
            body,
            // The roadmap's summary and the epic's "Done when" (ADR-0108); the body keeps both too.
            outcome: oneLine(milestone.goal),
            acceptanceCriteria: milestone.doneWhen.map(oneLine),
          },
          actor,
        ));
      // Before the epic is recorded, so a failure here is retried by approving again.
      if (this.milestones) {
        const outcome = oneLine(milestone.goal);
        const named =
          existingMilestones.find((m) => m.name === title && m.outcome === outcome) ??
          (await this.milestones.create(
            projectId,
            {
              name: title,
              outcome,
              status: "approved",
              ...(milestone.case ? { case: milestone.case } : {}),
            },
            actor,
            "approved project plan",
          ));
        await this.milestones.setEpicMilestone(
          projectId,
          epic.id,
          named.id,
          actor,
          "approved project plan",
        );
      }
      epics.push(epic);
      current = { ...current, epicIds: [...current.epicIds, epic.id] };
      await this.tracker.updateProject(projectId, { projectPlan: current });
    }
    const done: ProjectPlan = { ...current, status: "approved" };
    await this.tracker.updateProject(projectId, { projectPlan: done });
    log("project plan approved", { projectId, epics: done.epicIds.length });
    this.onApproved(projectId, actor);
    return { plan: done, epics };
  }

  /** Every project whose plan waits for Andy, for the Needs-you inbox. */
  async waiting(): Promise<WaitingPlan[]> {
    return (await this.tracker.listProjects()).flatMap((p) =>
      p.projectPlan?.status === "proposed" || p.projectPlan?.status === "approving"
        ? [{ projectId: p.id, key: p.key, name: p.name, plan: p.projectPlan }]
        : [],
    );
  }

  private async project(projectId: string): Promise<Project> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    return project;
  }
}

/**
 * After Andy answers question `index` (AI-481's rule, ADR-0191): a redraft is due when no required
 * question is open and either this one was required or none is open at all. So optional answers
 * given first ride along with the last required one, and an all-optional draft waits for all.
 */
export function draftRedraftDue(
  questions: readonly { required: boolean }[],
  answers: readonly Pick<DraftAnswer, "question">[],
  index: number,
): boolean {
  const answered = new Set(answers.map((a) => a.question));
  const open = questions.map((_, i) => i).filter((i) => !answered.has(i));
  if (open.some((i) => questions[i]?.required)) return false;
  return Boolean(questions[index]?.required) || open.length === 0;
}

/** A waiting draft may be redrafted once it has an answer and no required question is open. */
export function draftRedraftable(
  questions: readonly { required: boolean }[],
  answers: readonly Pick<DraftAnswer, "question">[],
): boolean {
  const answered = new Set(answers.map((a) => a.question));
  return answers.length > 0 && !questions.some((q, i) => q.required && !answered.has(i));
}

export const planRedraftable = (plan: ProjectPlan): boolean =>
  plan.status === "proposed" && draftRedraftable(plan.proposal.questions, plan.answers);

/**
 * For the next draft's prompt: the plan's answered questions (settled: fold them in) and the ones
 * Andy left (the recommendation stands: don't ask again). Null when it asked nothing.
 */
export function planPriorAnswers(plan: ProjectPlan | null): {
  answers: { question: string; answer: string }[];
  unanswered: { question: string; used: string }[];
} | null {
  if (!plan || (plan.status !== "proposed" && plan.status !== "rejected")) return null;
  const questions = plan.proposal.questions;
  if (questions.length === 0) return null;
  const byIndex = new Map(plan.answers.map((a) => [a.question, a.answer]));
  return {
    answers: questions.flatMap((q, i) => {
      const answer = byIndex.get(i);
      return answer !== undefined ? [{ question: q.question, answer }] : [];
    }),
    unanswered: questions.flatMap((q, i) =>
      byIndex.has(i) ? [] : [{ question: q.question, used: q.recommendation.answer }],
    ),
  };
}

/**
 * A redraft replaces the waiting plan, and its answers with it: the redraft's prompt carried them.
 * Answers given after the redraft started (`since`) missed that prompt, so their questions move
 * into the new plan, answered, after its own (while there is room): they show, and the next
 * redraft uses them.
 */
function carryLateAnswers(
  proposal: ProjectPlanProposal,
  previous: ProjectPlan | null,
  since: string | undefined,
): { proposal: ProjectPlanProposal; answers: DraftAnswer[] } {
  if (since === undefined || previous?.status !== "proposed") return { proposal, answers: [] };
  const start = Date.parse(since);
  const late = previous.answers.filter(
    (a) => Date.parse(a.answeredAt) > start && previous.proposal.questions[a.question],
  );
  const room = Math.max(0, DRAFT_QUESTION_LIMITS.questions - proposal.questions.length);
  const carried = late.slice(0, room);
  if (carried.length === 0) return { proposal, answers: [] };
  return {
    proposal: {
      ...proposal,
      questions: [
        ...proposal.questions,
        ...carried.flatMap((a) => {
          const q = previous.proposal.questions[a.question];
          return q ? [q] : [];
        }),
      ],
    },
    answers: carried.map((a, i) => ({ ...a, question: proposal.questions.length + i })),
  };
}

/** Why a chat turn can't change the plan now (it is being approved, or approved), or null. */
export function planChatRefusal(plan: ProjectPlan | null): string | null {
  if (plan?.status === "approving") return "the plan is being approved: finish its approval";
  if (plan?.status === "approved") return "the plan is approved already";
  return null;
}

/** An epic's body: the milestone's goal, its checks and its rough slices, one line each. */
export function epicBody(m: PlannedMilestone): string {
  const list = (items: string[]) => items.map((i) => `- ${plainAnswer(i)}`).join("\n");
  return [
    plainAnswer(m.goal),
    `**Done when**\n\n${list(m.doneWhen)}`,
    `**Rough slices** (refinement cuts the real tickets)\n\n${list(m.slices)}`,
  ].join("\n\n");
}

/** Plain text on one line: an outcome or a criterion is not markdown. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

function log(message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity: "INFO", message, component: "project-plan", ...fields }));
}
