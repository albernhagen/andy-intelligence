import {
  Stage,
  type AnsweredVia,
  type EventActor,
  type Project,
  type Question,
  type Ticket,
  type TicketEvent,
  type AdrHoldRequest,
  type AdrHoldResult,
} from "../entities";
import {
  ProjectPatch,
  PullRequestLink,
  WorkTrackerError,
  type NewProject,
  type NewQuestion,
  type NewTicket,
  type QuestionFilter,
  QUESTION_LIST_READ_MAX,
  TICKET_EVENT_READ_MAX,
  TICKET_LIST_READ_MAX,
  type TicketChange,
  type TicketFilter,
  type WorkTracker,
} from "../ports";
import {
  applyAdrHold,
  applyTicketChange,
  type AdrCounterState,
  buildProject,
  buildQuestion,
  buildTicket,
  compareRanks,
  event,
  notFound,
  projectChanged,
  releaseAdrHoldsFrom,
} from "../ports/work-tracker-support";

/** In-memory WorkTracker. Writes are synchronous, so each one is trivially atomic. */
export class InMemoryWorkTracker implements WorkTracker {
  private readonly projects = new Map<string, Project>();
  private readonly tickets = new Map<string, Ticket>();
  private readonly events = new Map<string, TicketEvent[]>();
  private readonly questions = new Map<string, Question>();
  private readonly counters = new Map<string, number>();
  private readonly adrCounters = new Map<string, AdrCounterState>();
  constructor(private readonly now: () => Date = () => new Date()) {}

  async createProject(input: NewProject): Promise<Project> {
    const project = buildProject(input);
    if (this.projects.has(project.id)) {
      throw new WorkTrackerError("conflict", `project key already used: ${project.key}`);
    }
    this.projects.set(project.id, project);
    return structuredClone(project);
  }

  async getProject(projectId: string): Promise<Project | null> {
    return clone(this.projects.get(projectId));
  }

  async listProjects(): Promise<Project[]> {
    return [...this.projects.values()].map((p) => structuredClone(p));
  }

  async updateProject(
    projectId: string,
    patch: ProjectPatch,
    ifCurrent?: (current: Project) => boolean,
  ): Promise<Project> {
    const project = this.projects.get(projectId);
    if (!project) throw notFound("project", projectId);
    if (ifCurrent && !ifCurrent(structuredClone(project))) throw projectChanged(projectId);
    const updated = { ...project, ...ProjectPatch.parse(patch) } as Project;
    this.projects.set(projectId, updated);
    return structuredClone(updated);
  }

  async reserveAdrNumber(projectId: string, atLeast: number): Promise<number> {
    if (!this.projects.has(projectId)) throw notFound("project", projectId);
    const counter = this.adrCounter(projectId);
    const next = Math.max(atLeast, counter.last) + 1;
    this.adrCounters.set(projectId, { ...counter, last: next });
    return next;
  }

  async holdAdrNumber(
    projectId: string,
    atLeast: number,
    req: AdrHoldRequest,
  ): Promise<AdrHoldResult> {
    if (!this.projects.has(projectId)) throw notFound("project", projectId);
    const { state, result } = applyAdrHold(this.adrCounter(projectId), atLeast, req);
    this.adrCounters.set(projectId, state);
    return structuredClone(result);
  }

  async releaseAdrHolds(projectId: string, holder: string): Promise<number[]> {
    if (!this.projects.has(projectId)) throw notFound("project", projectId);
    const { state, released } = releaseAdrHoldsFrom(this.adrCounter(projectId), holder);
    this.adrCounters.set(projectId, state);
    return released;
  }

  private adrCounter(projectId: string): AdrCounterState {
    return this.adrCounters.get(projectId) ?? { last: 0, holds: [] };
  }

  async createTicket(projectId: string, input: NewTicket, actor: EventActor): Promise<Ticket> {
    const project = this.projects.get(projectId);
    if (!project) throw notFound("project", projectId);
    const number = (this.counters.get(projectId) ?? 0) + 1;
    const { ticket, events } = buildTicket(project, number, input, actor, this.now());
    this.counters.set(projectId, number);
    this.tickets.set(ticket.id, ticket);
    this.events.set(ticket.id, events);
    return structuredClone(ticket);
  }

  async getTicket(projectId: string, ticketId: string): Promise<Ticket | null> {
    const ticket = this.tickets.get(ticketId);
    return ticket?.projectId === projectId ? structuredClone(ticket) : null;
  }

  async listTickets(projectId: string, filter: TicketFilter = {}): Promise<Ticket[]> {
    return [...this.tickets.values()]
      .filter((t) => t.projectId === projectId)
      .filter((t) => filter.stage === undefined || t.stage === filter.stage)
      .filter((t) => (filter.needsAttention ?? t.needsAttention) === t.needsAttention)
      .filter((t) => filter.archived === undefined || t.archived === filter.archived)
      .filter((t) => !filter.upNext || (t.stage === "backlog" && t.upNextRank !== null))
      .filter((t) => !filter.queued || t.queuedAt != null)
      .filter((t) => filter.parentId === undefined || t.parentId === filter.parentId)
      .filter((t) => filter.milestoneId === undefined || t.milestoneId === filter.milestoneId)
      .filter((t) => filter.blockedBy === undefined || t.blockedBy.includes(filter.blockedBy))
      .slice(0, TICKET_LIST_READ_MAX)
      .sort((a, b) => compareRanks(a.rank, b.rank))
      .map((t) => structuredClone(t));
  }

  async listTicketsChangedSince(projectId: string, since: string): Promise<Ticket[]> {
    return [...this.tickets.values()]
      .filter((t) => t.projectId === projectId && t.updatedAt >= since)
      .slice(0, TICKET_LIST_READ_MAX)
      .sort((a, b) => compareRanks(a.rank, b.rank))
      .map((t) => structuredClone(t));
  }

  async getTicketByKey(projectId: string, key: string): Promise<Ticket | null> {
    const ticket = [...this.tickets.values()].find(
      (t) => t.projectId === projectId && t.key === key,
    );
    return ticket ? structuredClone(ticket) : null;
  }

  async countChildrenByStage(projectId: string, parentId: string): Promise<Record<Stage, number>> {
    const counts = Object.fromEntries(Stage.options.map((s) => [s, 0])) as Record<Stage, number>;
    for (const t of this.tickets.values()) {
      if (t.projectId === projectId && t.parentId === parentId) counts[t.stage]++;
    }
    return counts;
  }

  async countByStage(projectId: string): Promise<Record<Stage, number>> {
    const counts = Object.fromEntries(Stage.options.map((s) => [s, 0])) as Record<Stage, number>;
    for (const t of this.tickets.values()) {
      if (t.projectId === projectId && !t.archived && t.type !== "epic") counts[t.stage]++;
    }
    return counts;
  }

  async updateTicket(
    projectId: string,
    ticketId: string,
    change: TicketChange,
    actor: EventActor,
  ): Promise<Ticket> {
    const current = this.requireTicket(projectId, ticketId);
    const { ticket, events } = applyTicketChange(current, change, actor, this.now());
    this.tickets.set(ticket.id, ticket);
    this.events.get(ticket.id)?.push(...events);
    return structuredClone(ticket);
  }

  async addComment(
    projectId: string,
    ticketId: string,
    body: string,
    actor: EventActor,
  ): Promise<TicketEvent> {
    const ticket = this.requireTicket(projectId, ticketId);
    const comment = event(ticket, "comment", actor, this.now(), body);
    this.events.get(ticket.id)?.push(comment);
    return structuredClone(comment);
  }

  async linkPullRequest(
    projectId: string,
    ticketId: string,
    link: PullRequestLink,
    actor: EventActor,
  ): Promise<TicketEvent> {
    const ticket = this.requireTicket(projectId, ticketId);
    const linked = event(ticket, "pr_linked", actor, this.now(), null, PullRequestLink.parse(link));
    this.events.get(ticket.id)?.push(linked);
    return structuredClone(linked);
  }

  async listEvents(projectId: string, ticketId: string): Promise<TicketEvent[]> {
    this.requireTicket(projectId, ticketId);
    return structuredClone((this.events.get(ticketId) ?? []).slice(-TICKET_EVENT_READ_MAX));
  }

  async listStageChanges(projectId: string, ticketId: string): Promise<TicketEvent[]> {
    if (this.tickets.get(ticketId)?.projectId !== projectId) return [];
    return structuredClone(
      (this.events.get(ticketId) ?? [])
        .filter((e) => e.kind === "stage_changed")
        .slice(-TICKET_EVENT_READ_MAX),
    );
  }

  async listNeedsYouRaises(projectId: string, ticketId: string): Promise<string[]> {
    if (this.tickets.get(ticketId)?.projectId !== projectId) return [];
    return (this.events.get(ticketId) ?? [])
      .filter((e) => e.kind === "fields_changed" && raisesFlag(e))
      .slice(-TICKET_EVENT_READ_MAX)
      .map((e) => e.createdAt);
  }

  async getLatestPullRequest(projectId: string, ticketId: string): Promise<PullRequestLink | null> {
    if (this.tickets.get(ticketId)?.projectId !== projectId) return null;
    const linked = (this.events.get(ticketId) ?? []).filter((e) => e.kind === "pr_linked").at(-1);
    return linked ? PullRequestLink.parse(linked.data) : null;
  }

  async askQuestion(
    projectId: string,
    ticketId: string,
    input: NewQuestion,
    actor: EventActor,
  ): Promise<Question> {
    const ticket = this.requireTicket(projectId, ticketId);
    const at = this.now();
    const question = buildQuestion(ticket, input, at);
    this.questions.set(question.id, question);
    this.events
      .get(ticket.id)
      ?.push(
        event(ticket, "question_asked", actor, at, question.text, { questionId: question.id }),
      );
    return structuredClone(question);
  }

  async askQuestions(
    projectId: string,
    ticketId: string,
    inputs: NewQuestion[],
    actor: EventActor,
    runId?: string,
  ): Promise<Question[]> {
    const ticket = this.requireTicket(projectId, ticketId);
    const at = this.now();
    // Build every question before storing any, so a bad input writes nothing.
    const questions = inputs.map((input, index) =>
      buildQuestion(ticket, input, at, runId ? { runId, index } : null),
    );
    if (runId && questions.length > 0 && this.questions.has(questions[0]!.id)) {
      return [...this.questions.values()]
        .filter((q) => q.runId === runId)
        .map((q) => structuredClone(q));
    }
    for (const question of questions) {
      this.questions.set(question.id, question);
      this.events
        .get(ticket.id)
        ?.push(
          event(ticket, "question_asked", actor, at, question.text, { questionId: question.id }),
        );
    }
    return structuredClone(questions);
  }

  async answerQuestion(
    questionId: string,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
  ): Promise<Question> {
    const question = this.questions.get(questionId);
    if (!question) throw notFound("question", questionId);
    if (question.status !== "open") {
      throw new WorkTrackerError("conflict", `question is ${question.status}: ${questionId}`);
    }
    const at = this.now();
    const answered: Question = {
      ...question,
      status: "answered",
      answer,
      answeredVia: via,
      answeredAt: at.toISOString(),
    };
    this.questions.set(questionId, answered);
    const ticket = this.requireTicket(question.projectId, question.ticketId);
    this.events
      .get(ticket.id)
      ?.push(event(ticket, "question_answered", actor, at, answer, { questionId, via }));
    return structuredClone(answered);
  }

  async withdrawQuestion(questionId: string, actor: EventActor): Promise<Question> {
    const question = this.questions.get(questionId);
    if (!question) throw notFound("question", questionId);
    if (question.status !== "open") {
      throw new WorkTrackerError("conflict", `question is ${question.status}: ${questionId}`);
    }
    const withdrawn: Question = { ...question, status: "withdrawn" };
    this.questions.set(questionId, withdrawn);
    const ticket = this.requireTicket(question.projectId, question.ticketId);
    this.events
      .get(ticket.id)
      ?.push(event(ticket, "question_withdrawn", actor, this.now(), null, { questionId }));
    return structuredClone(withdrawn);
  }

  async reopenQuestion(questionId: string, actor: EventActor): Promise<Question> {
    const q = this.questions.get(questionId);
    if (!q) throw notFound("question", questionId);
    if (q.status !== "answered") throw new WorkTrackerError("conflict", `question is ${q.status}`);
    const open: Question = {
      ...q,
      status: "open",
      answer: null,
      answeredVia: null,
      answeredAt: null,
    };
    this.questions.set(questionId, open);
    const t = this.requireTicket(q.projectId, q.ticketId);
    this.events
      .get(t.id)
      ?.push(event(t, "question_reopened", actor, this.now(), null, { questionId }));
    return structuredClone(open);
  }

  async getQuestion(questionId: string): Promise<Question | null> {
    return clone(this.questions.get(questionId));
  }

  async listQuestions(filter: QuestionFilter = {}): Promise<Question[]> {
    return [...this.questions.values()]
      .filter((q) => filter.projectId === undefined || q.projectId === filter.projectId)
      .filter((q) => filter.ticketId === undefined || q.ticketId === filter.ticketId)
      .filter((q) => filter.status === undefined || q.status === filter.status)
      .filter((q) => filter.createdSince === undefined || q.createdAt >= filter.createdSince)
      .slice(0, QUESTION_LIST_READ_MAX)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map((q) => structuredClone(q));
  }

  private requireTicket(projectId: string, ticketId: string): Ticket {
    const ticket = this.tickets.get(ticketId);
    if (ticket?.projectId !== projectId) throw notFound("ticket", ticketId);
    return ticket;
  }
}

/** A `fields_changed` diff that set the Needs-you flag (AI-1184). */
const raisesFlag = (e: TicketEvent) =>
  (e.data.diff as Record<string, { to?: unknown } | undefined> | undefined)?.needsAttention?.to ===
  true;

const clone = <T>(value: T | undefined): T | null =>
  value === undefined ? null : structuredClone(value);
