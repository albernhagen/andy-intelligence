import {
  FieldPath,
  type DocumentReference,
  type DocumentSnapshot,
  type Firestore,
  type Query,
} from "@google-cloud/firestore";
import {
  ProjectPatch,
  PullRequestLink,
  Stage,
  WorkTrackerError,
  AdrHold,
  QUESTION_LIST_READ_MAX,
  TICKET_EVENT_READ_MAX,
  TICKET_LIST_READ_MAX,
  applyAdrHold,
  applyTicketChange,
  buildProject,
  buildQuestion,
  buildTicket,
  compareRanks,
  event,
  notFound,
  projectChanged,
  releaseAdrHoldsFrom,
  type AdrCounterState,
  type AdrHoldRequest,
  type AdrHoldResult,
  type AnsweredVia,
  type EventActor,
  type NewProject,
  type NewQuestion,
  type NewTicket,
  type Project,
  type Question,
  type QuestionFilter,
  type Ticket,
  type TicketChange,
  type TicketEvent,
  type TicketFilter,
  type WorkTracker,
} from "@andy/contracts";
import { collections, typedCollection } from "./firestore";
import { warnIfCapped } from "./read-cap";

/** Logs a list read that reached its cap (AI-1079); returns the documents it read. */
function capped<T>(
  read: string,
  snap: { docs: { data(): T }[] },
  cap: number,
  projectId: string | null,
) {
  warnIfCapped("work-tracker", read, snap.docs.length, cap, { projectId });
  return snap.docs.map((d) => d.data());
}

/** Stored stage values that read as Done: `monitoring` until ADR-0069's upgrader rewrites it. */
const STORED_AS_DONE = ["done", "monitoring"];

/** The ADR counter document; older ones have only `last`. Holds are parsed, never trusted raw. */
function adrCounterState(snap: DocumentSnapshot): AdrCounterState {
  const last = (snap.get("last") as number | undefined) ?? 0;
  const holds = AdrHold.array().safeParse(snap.get("holds") ?? []);
  return { last, holds: holds.success ? holds.data : [] };
}

/** gRPC ALREADY_EXISTS, returned by `create()` on an existing document. */
const ALREADY_EXISTS = 6;

/**
 * WorkTracker on Firestore (ADR-0017). Each write and its history events commit in one
 * transaction. Queries use equality filters only, so no composite indexes are needed;
 * sorting happens in memory (single user, small collections). Each list read is capped
 * (AI-1079); one that reaches its cap returns the cut list and logs a warning.
 */
export class FirestoreWorkTracker implements WorkTracker {
  constructor(
    private readonly db: Firestore,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private projects() {
    return typedCollection(this.db, collections.projects.path(), collections.projects.schema);
  }
  private tickets(projectId: string) {
    return typedCollection(
      this.db,
      collections.tickets.path(projectId),
      collections.tickets.schema,
      collections.tickets.upgraders,
    );
  }
  private events(projectId: string, ticketId: string) {
    return typedCollection(
      this.db,
      collections.ticketEvents.path(projectId, ticketId),
      collections.ticketEvents.schema,
      collections.ticketEvents.upgraders,
    );
  }
  private questions() {
    return typedCollection(this.db, collections.questions.path(), collections.questions.schema);
  }
  /** Per-project ticket number counter; kept out of the Project schema. */
  private counter(projectId: string): DocumentReference {
    return this.db.collection("counters").doc(`tickets-${projectId}`);
  }

  async createProject(input: NewProject): Promise<Project> {
    const project = buildProject(input);
    try {
      await this.projects().doc(project.id).create(project);
    } catch (err) {
      if ((err as { code?: number }).code === ALREADY_EXISTS) {
        throw new WorkTrackerError("conflict", `project key already used: ${project.key}`);
      }
      throw err;
    }
    return project;
  }

  async getProject(projectId: string): Promise<Project | null> {
    return (await this.projects().doc(projectId).get()).data() ?? null;
  }

  async listProjects(): Promise<Project[]> {
    // bounded-by: one document per project; projects are added by hand
    return (await this.projects().get()).docs.map((d) => d.data());
  }

  async updateProject(
    projectId: string,
    patch: ProjectPatch,
    ifCurrent?: (current: Project) => boolean,
  ): Promise<Project> {
    const changes = ProjectPatch.parse(patch);
    return this.db.runTransaction(async (tx) => {
      const ref = this.projects().doc(projectId);
      const project = (await tx.get(ref)).data();
      if (!project) throw notFound("project", projectId);
      // Checked on the transaction's own read, so the check and the write are one step.
      if (ifCurrent && !ifCurrent(project)) throw projectChanged(projectId);
      const updated = { ...project, ...changes } as Project;
      tx.set(ref, updated);
      return updated;
    });
  }

  async reserveAdrNumber(projectId: string, atLeast: number): Promise<number> {
    if (!(await this.projects().doc(projectId).get()).exists) throw notFound("project", projectId);
    // One counter document per project, like ticket keys (ADR-0080). The transaction holds only
    // that document, so it never contends with writes to the project (the dispatcher's).
    const ref = this.adrCounterRef(projectId);
    return this.db.runTransaction(async (tx) => {
      const last = ((await tx.get(ref)).get("last") as number | undefined) ?? 0;
      const next = Math.max(atLeast, last) + 1;
      // merge: keeps the sessions' holds (AI-384) on the same document.
      tx.set(ref, { last: next }, { merge: true });
      return next;
    });
  }

  async holdAdrNumber(
    projectId: string,
    atLeast: number,
    req: AdrHoldRequest,
  ): Promise<AdrHoldResult> {
    if (!(await this.projects().doc(projectId).get()).exists) throw notFound("project", projectId);
    const ref = this.adrCounterRef(projectId);
    return this.db.runTransaction(async (tx) => {
      const { state, result } = applyAdrHold(adrCounterState(await tx.get(ref)), atLeast, req);
      tx.set(ref, state);
      return result;
    });
  }

  async releaseAdrHolds(projectId: string, holder: string): Promise<number[]> {
    if (!(await this.projects().doc(projectId).get()).exists) throw notFound("project", projectId);
    const ref = this.adrCounterRef(projectId);
    return this.db.runTransaction(async (tx) => {
      const { state, released } = releaseAdrHoldsFrom(adrCounterState(await tx.get(ref)), holder);
      if (released.length) tx.set(ref, state);
      return released;
    });
  }

  private adrCounterRef(projectId: string) {
    return this.db.collection("counters").doc(`adr-${projectId}`);
  }

  async createTicket(projectId: string, input: NewTicket, actor: EventActor): Promise<Ticket> {
    return this.db.runTransaction(async (tx) => {
      const project = (await tx.get(this.projects().doc(projectId))).data();
      if (!project) throw notFound("project", projectId);
      const last = ((await tx.get(this.counter(projectId))).get("last") as number | undefined) ?? 0;
      const { ticket, events } = buildTicket(project, last + 1, input, actor, this.now());
      tx.set(this.counter(projectId), { last: last + 1 });
      tx.create(this.tickets(projectId).doc(ticket.id), ticket);
      for (const e of events) tx.create(this.events(projectId, ticket.id).doc(e.id), e);
      return ticket;
    });
  }

  async getTicket(projectId: string, ticketId: string): Promise<Ticket | null> {
    return (await this.tickets(projectId).doc(ticketId).get()).data() ?? null;
  }

  async listTickets(projectId: string, filter: TicketFilter = {}): Promise<Ticket[]> {
    let query: Query<Ticket> = this.tickets(projectId);
    // AI-315: Up next is a single-field inequality on `upNextRank` (automatic index; a document
    // without the field is in Ideas, so it is rightly left out). An equality on another field
    // would need a composite index, so the stage and the other filters apply in memory then.
    if (filter.upNext) {
      const snap = await query.where("upNextRank", "!=", null).limit(TICKET_LIST_READ_MAX).get();
      const found = capped("listTickets.upNext", snap, TICKET_LIST_READ_MAX, projectId);
      return found
        .filter((t) => t.stage === "backlog" && t.upNextRank !== null)
        .filter((t) => filter.archived === undefined || t.archived === filter.archived)
        .filter(
          (t) => filter.needsAttention === undefined || t.needsAttention === filter.needsAttention,
        )
        .filter((t) => filter.parentId === undefined || t.parentId === filter.parentId)
        .filter((t) => filter.milestoneId === undefined || t.milestoneId === filter.milestoneId)
        .sort((a, b) => compareRanks(a.rank, b.rank));
    }
    // AI-1286: tickets one key blocks, by one array-contains filter (automatic single-field
    // index); few, so the other filters apply in memory.
    if (filter.blockedBy !== undefined) {
      const key = filter.blockedBy;
      const snap = await query
        .where("blockedBy", "array-contains", key)
        .limit(TICKET_LIST_READ_MAX)
        .get();
      const found = capped("listTickets.blockedBy", snap, TICKET_LIST_READ_MAX, projectId);
      return found
        .filter((t) => t.blockedBy.includes(key))
        .filter((t) => filter.stage === undefined || t.stage === filter.stage)
        .filter((t) => filter.archived === undefined || t.archived === filter.archived)
        .filter(
          (t) => filter.needsAttention === undefined || t.needsAttention === filter.needsAttention,
        )
        .filter((t) => filter.parentId === undefined || t.parentId === filter.parentId)
        .sort((a, b) => compareRanks(a.rank, b.rank));
    }
    // AI-899: queued starts, the same single-field inequality (on `queuedAt`); few, so the
    // other filters apply in memory.
    if (filter.queued) {
      const snap = await query.where("queuedAt", "!=", null).limit(TICKET_LIST_READ_MAX).get();
      const found = capped("listTickets.queued", snap, TICKET_LIST_READ_MAX, projectId);
      return found
        .filter((t) => t.queuedAt !== null)
        .filter((t) => filter.stage === undefined || t.stage === filter.stage)
        .filter((t) => filter.archived === undefined || t.archived === filter.archived)
        .sort((a, b) => compareRanks(a.rank, b.rank));
    }
    // v2 documents may still store `monitoring` for Done until their next write (ticketV2toV3),
    // so a Done filter matches both stored values; the converter returns them as Done.
    if (filter.stage !== undefined) {
      query =
        filter.stage === "done"
          ? query.where("stage", "in", STORED_AS_DONE)
          : query.where("stage", "==", filter.stage);
    }
    // Older documents have no `archived` field (read as false), and an equality query on false
    // would skip them, so `archived: false` filters in memory. `needsAttention` filters in memory
    // too: v1 documents store it as `needsYou` until their next write (ticketV1toV2).
    if (filter.archived === true) query = query.where("archived", "==", true);
    // ADR-0164: an epic's children. Equality filters only, so no composite index is needed.
    if (filter.parentId !== undefined) query = query.where("parentId", "==", filter.parentId);
    // AI-482: a milestone's top-level epics. Equality only, so the automatic index serves it.
    if (filter.milestoneId !== undefined) {
      query = query.where("milestoneId", "==", filter.milestoneId);
    }
    const snap = await query.limit(TICKET_LIST_READ_MAX).get();
    const tickets = capped("listTickets", snap, TICKET_LIST_READ_MAX, projectId)
      .filter((t) => filter.archived !== false || !t.archived)
      .filter(
        (t) => filter.needsAttention === undefined || t.needsAttention === filter.needsAttention,
      );
    return tickets.sort((a, b) => compareRanks(a.rank, b.rank));
  }

  /** One range filter on `updatedAt`: a single-field index, no composite one (AI-317). */
  async listTicketsChangedSince(projectId: string, since: string): Promise<Ticket[]> {
    const snap = await this.tickets(projectId)
      .where("updatedAt", ">=", since)
      .limit(TICKET_LIST_READ_MAX)
      .get();
    return capped("listTicketsChangedSince", snap, TICKET_LIST_READ_MAX, projectId).sort((a, b) =>
      compareRanks(a.rank, b.rank),
    );
  }

  async getTicketByKey(projectId: string, key: string): Promise<Ticket | null> {
    const found = await this.tickets(projectId).where("key", "==", key).limit(1).get();
    return found.docs[0]?.data() ?? null;
  }

  /**
   * Count aggregations, equality filters only (no composite index). Older documents have no
   * `archived` field, so unarchived = all − archived; v2 Done may be stored as `monitoring`.
   * Epics are left out (ADR-0164): unarchived epics are counted the same way and subtracted.
   */
  async countByStage(projectId: string): Promise<Record<Stage, number>> {
    const tickets = this.tickets(projectId);
    const unarchived = async (query: Query<Ticket>) => {
      const [all, archived] = await Promise.all([
        query.count().get(),
        query.where("archived", "==", true).count().get(),
      ]);
      return all.data().count - archived.data().count;
    };
    const count = async (stored: string) => {
      const byStage = tickets.where("stage", "==", stored);
      const [all, epics] = await Promise.all([
        unarchived(byStage),
        unarchived(byStage.where("type", "==", "epic")),
      ]);
      return all - epics;
    };
    const counted = await Promise.all(
      Stage.options.map(async (stage) => {
        const stored = stage === "done" ? STORED_AS_DONE : [stage];
        const counts = await Promise.all(stored.map(count));
        return [stage, counts.reduce((a, b) => a + b, 0)] as const;
      }),
    );
    return Object.fromEntries(counted) as Record<Stage, number>;
  }

  /**
   * ADR-0164: one count aggregation per stored stage, equality filters only (no composite index);
   * archived children count too. v2 Done may be stored as `monitoring`.
   */
  async countChildrenByStage(projectId: string, parentId: string): Promise<Record<Stage, number>> {
    const children = this.tickets(projectId).where("parentId", "==", parentId);
    const counted = await Promise.all(
      Stage.options.map(async (stage) => {
        const stored = stage === "done" ? STORED_AS_DONE : [stage];
        const counts = await Promise.all(
          stored.map(
            async (s) => (await children.where("stage", "==", s).count().get()).data().count,
          ),
        );
        return [stage, counts.reduce((a, b) => a + b, 0)] as const;
      }),
    );
    return Object.fromEntries(counted) as Record<Stage, number>;
  }

  async updateTicket(
    projectId: string,
    ticketId: string,
    change: TicketChange,
    actor: EventActor,
  ): Promise<Ticket> {
    return this.db.runTransaction(async (tx) => {
      const ref = this.tickets(projectId).doc(ticketId);
      const current = (await tx.get(ref)).data();
      if (!current) throw notFound("ticket", ticketId);
      const { ticket, events } = applyTicketChange(current, change, actor, this.now());
      if (events.length === 0) return current;
      tx.set(ref, ticket);
      for (const e of events) tx.create(this.events(projectId, ticketId).doc(e.id), e);
      return ticket;
    });
  }

  async addComment(
    projectId: string,
    ticketId: string,
    body: string,
    actor: EventActor,
  ): Promise<TicketEvent> {
    return this.db.runTransaction(async (tx) => {
      const ticket = (await tx.get(this.tickets(projectId).doc(ticketId))).data();
      if (!ticket) throw notFound("ticket", ticketId);
      const comment = event(ticket, "comment", actor, this.now(), body);
      tx.create(this.events(projectId, ticketId).doc(comment.id), comment);
      return comment;
    });
  }

  async linkPullRequest(
    projectId: string,
    ticketId: string,
    link: PullRequestLink,
    actor: EventActor,
  ): Promise<TicketEvent> {
    const data = PullRequestLink.parse(link);
    return this.db.runTransaction(async (tx) => {
      const ticket = (await tx.get(this.tickets(projectId).doc(ticketId))).data();
      if (!ticket) throw notFound("ticket", ticketId);
      const linked = event(ticket, "pr_linked", actor, this.now(), null, data);
      tx.create(this.events(projectId, ticketId).doc(linked.id), linked);
      return linked;
    });
  }

  async listEvents(projectId: string, ticketId: string): Promise<TicketEvent[]> {
    if (!(await this.getTicket(projectId, ticketId))) throw notFound("ticket", ticketId);
    // Read newest first so the cap keeps the newest events, then return them oldest first.
    // `createdAt` is the event id's millisecond; Firestore breaks ties by id in the same
    // direction, so this is write order. Not `documentId() desc`: a bare descending key scan
    // is refused ("Firestore does not support descending key scans").
    const snap = await this.events(projectId, ticketId)
      .orderBy("createdAt", "desc")
      .limit(TICKET_EVENT_READ_MAX)
      .get();
    return capped("listEvents", snap, TICKET_EVENT_READ_MAX, projectId).reverse();
  }

  /**
   * An equality filter on `kind` ordered by document id (the single-field index serves both):
   * the newest is the highest id, so one document is read.
   */
  async getLatestPullRequest(projectId: string, ticketId: string): Promise<PullRequestLink | null> {
    const snap = await this.events(projectId, ticketId)
      .where("kind", "==", "pr_linked")
      .orderBy(FieldPath.documentId(), "desc")
      .limit(1)
      .get();
    const newest = snap.docs[0]?.data();
    return newest ? PullRequestLink.parse(newest.data) : null;
  }

  /** An equality filter on `kind` (single-field index), the newest cap, in write order (AI-816). */
  async listStageChanges(projectId: string, ticketId: string): Promise<TicketEvent[]> {
    const snap = await this.events(projectId, ticketId)
      .where("kind", "==", "stage_changed")
      .orderBy(FieldPath.documentId(), "desc")
      .limit(TICKET_EVENT_READ_MAX)
      .get();
    return capped("listStageChanges", snap, TICKET_EVENT_READ_MAX, projectId).reverse();
  }

  /**
   * AI-1184: one equality filter on the diff's nested `needsAttention.to` (its single-field
   * index), ordered by document id like `listStageChanges`; only `fields_changed` events carry
   * a diff, and a diff holds only changed fields, so `to: true` is a raise from false.
   */
  async listNeedsYouRaises(projectId: string, ticketId: string): Promise<string[]> {
    const snap = await this.events(projectId, ticketId)
      .where("data.diff.needsAttention.to", "==", true)
      .orderBy(FieldPath.documentId(), "desc")
      .limit(TICKET_EVENT_READ_MAX)
      .get();
    return capped("listNeedsYouRaises", snap, TICKET_EVENT_READ_MAX, projectId)
      .reverse()
      .map((e) => e.createdAt);
  }

  async askQuestion(
    projectId: string,
    ticketId: string,
    input: NewQuestion,
    actor: EventActor,
  ): Promise<Question> {
    return this.db.runTransaction(async (tx) => {
      const ticket = (await tx.get(this.tickets(projectId).doc(ticketId))).data();
      if (!ticket) throw notFound("ticket", ticketId);
      const at = this.now();
      const question = buildQuestion(ticket, input, at);
      const asked = event(ticket, "question_asked", actor, at, question.text, {
        questionId: question.id,
      });
      tx.create(this.questions().doc(question.id), question);
      tx.create(this.events(projectId, ticketId).doc(asked.id), asked);
      return question;
    });
  }

  async askQuestions(
    projectId: string,
    ticketId: string,
    inputs: NewQuestion[],
    actor: EventActor,
    runId?: string,
  ): Promise<Question[]> {
    return this.db.runTransaction(async (tx) => {
      const ticket = (await tx.get(this.tickets(projectId).doc(ticketId))).data();
      if (!ticket) throw notFound("ticket", ticketId);
      const at = this.now();
      const questions = inputs.map((input, index) =>
        buildQuestion(ticket, input, at, runId ? { runId, index } : null),
      );
      if (questions.length === 0) return [];
      const refs = questions.map((q) => this.questions().doc(q.id));
      if (runId) {
        // Ids derive from the run, so a replay finds them; reads come before any write.
        const existing = (await tx.getAll(...refs)).flatMap((d) => d.data() ?? []);
        if (existing.length > 0) return existing;
      }
      questions.forEach((question, i) => {
        const asked = event(ticket, "question_asked", actor, at, question.text, {
          questionId: question.id,
        });
        tx.create(refs[i]!, question);
        tx.create(this.events(projectId, ticketId).doc(asked.id), asked);
      });
      return questions;
    });
  }

  async answerQuestion(
    questionId: string,
    answer: string,
    via: AnsweredVia,
    actor: EventActor,
  ): Promise<Question> {
    return this.db.runTransaction(async (tx) => {
      const ref = this.questions().doc(questionId);
      const question = (await tx.get(ref)).data();
      if (!question) throw notFound("question", questionId);
      if (question.status !== "open") {
        throw new WorkTrackerError("conflict", `question is ${question.status}: ${questionId}`);
      }
      const ticketRef = this.tickets(question.projectId).doc(question.ticketId);
      const ticket = (await tx.get(ticketRef)).data();
      if (!ticket) throw notFound("ticket", question.ticketId);
      const at = this.now();
      const answered: Question = {
        ...question,
        status: "answered",
        answer,
        answeredVia: via,
        answeredAt: at.toISOString(),
      };
      const e = event(ticket, "question_answered", actor, at, answer, { questionId, via });
      tx.set(ref, answered);
      tx.create(this.events(ticket.projectId, ticket.id).doc(e.id), e);
      return answered;
    });
  }

  async withdrawQuestion(questionId: string, actor: EventActor): Promise<Question> {
    return this.db.runTransaction(async (tx) => {
      const ref = this.questions().doc(questionId);
      const question = (await tx.get(ref)).data();
      if (!question) throw notFound("question", questionId);
      if (question.status !== "open") {
        throw new WorkTrackerError("conflict", `question is ${question.status}: ${questionId}`);
      }
      const ticketRef = this.tickets(question.projectId).doc(question.ticketId);
      const ticket = (await tx.get(ticketRef)).data();
      if (!ticket) throw notFound("ticket", question.ticketId);
      const withdrawn: Question = { ...question, status: "withdrawn" };
      const e = event(ticket, "question_withdrawn", actor, this.now(), null, { questionId });
      tx.set(ref, withdrawn);
      tx.create(this.events(ticket.projectId, ticket.id).doc(e.id), e);
      return withdrawn;
    });
  }

  async reopenQuestion(questionId: string, actor: EventActor): Promise<Question> {
    return this.db.runTransaction(async (tx) => {
      const ref = this.questions().doc(questionId);
      const question = (await tx.get(ref)).data();
      if (!question) throw notFound("question", questionId);
      if (question.status !== "answered") {
        throw new WorkTrackerError("conflict", `question is ${question.status}: ${questionId}`);
      }
      const ticketRef = this.tickets(question.projectId).doc(question.ticketId);
      const ticket = (await tx.get(ticketRef)).data();
      if (!ticket) throw notFound("ticket", question.ticketId);
      const reopened: Question = {
        ...question,
        status: "open",
        answer: null,
        answeredVia: null,
        answeredAt: null,
      };
      const e = event(ticket, "question_reopened", actor, this.now(), null, { questionId });
      tx.set(ref, reopened);
      tx.create(this.events(ticket.projectId, ticket.id).doc(e.id), e);
      return reopened;
    });
  }

  async getQuestion(questionId: string): Promise<Question | null> {
    return (await this.questions().doc(questionId).get()).data() ?? null;
  }

  async listQuestions(filter: QuestionFilter = {}): Promise<Question[]> {
    // AI-949: a range on `createdAt` alone (single-field index; with an equality it would need a
    // composite one), the other filters in memory: a day's questions across projects are few.
    if (filter.createdSince !== undefined) {
      const snap = await this.questions()
        .where("createdAt", ">=", filter.createdSince)
        .limit(QUESTION_LIST_READ_MAX)
        .get();
      const found = capped("listQuestions.createdSince", snap, QUESTION_LIST_READ_MAX, null);
      return found
        .filter((q) => filter.projectId === undefined || q.projectId === filter.projectId)
        .filter((q) => filter.ticketId === undefined || q.ticketId === filter.ticketId)
        .filter((q) => filter.status === undefined || q.status === filter.status)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    }
    let query: Query<Question> = this.questions();
    if (filter.projectId !== undefined) query = query.where("projectId", "==", filter.projectId);
    if (filter.ticketId !== undefined) query = query.where("ticketId", "==", filter.ticketId);
    if (filter.status !== undefined) query = query.where("status", "==", filter.status);
    const snap = await query.limit(QUESTION_LIST_READ_MAX).get();
    const questions = capped(
      "listQuestions",
      snap,
      QUESTION_LIST_READ_MAX,
      filter.projectId ?? null,
    );
    return questions.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
}
