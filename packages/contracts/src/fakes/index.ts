import { AGENT_TOKEN_SECRET_PATHS } from "../entities/agent-token";
import { DocsCommit } from "../entities/sections";
import { editFakeBody, listFakeOpenPrs, retitleFakePr, type BodyEditor } from "./pr-body";
import * as prClose from "./pr-close";
import { postFakeCheck, withPostedChecks, type PostedCheck } from "./posted-checks";
import { fakeMarkDeferred, fakeReviewComment, type FakeComment } from "./pr-comments";
import {
  AgentTokenTarget,
  type AgentTokenDelete,
  type AgentTokenWrite,
  RELEASE_TAG_PATTERN,
  FileProposal,
  BaselineProposal,
  type AppAccess,
  assertSettingSubpath,
  assertSettingWrite,
  type RepoSettingMethod,
  type RepoSettingRead,
  Repo,
  RepoName,
  Stage,
  type ChangedFile,
  type CheckAnnotation,
  type CommitCheck,
  type HeadCheck,
  type Listing,
  type PullRequest,
  type PullRequestCommit,
  type CommitRange,
  type PullRequestDetails,
  type ProposedPullRequest,
  type RepoToken,
  type RequiredCheck,
  type WorkflowDispatch,
  type WorkflowRun,
  type AnsweredVia,
  type EventActor,
  type Project,
  type ProviderKey,
  type Question,
  type QuotaClear,
  type QuotaDiscard,
  type QuotaReading,
  type QuotaWindow,
  type Ticket,
  type TicketEvent,
  type AdrHoldRequest,
  type AdrHoldResult,
} from "../entities";
import {
  type DependencyAlertListing,
  type ImageScanListing,
  ProjectPatch,
  PullRequestLink,
  RunRequest,
  WorkTrackerError,
  type CodeHost,
  type ReleaseTagResult,
  type Executor,
  type NewProject,
  type NewQuestion,
  type NewTicket,
  type OAuthGrant,
  type OAuthGrantStore,
  type QuestionFilter,
  type QuotaStore,
  quotaClearId,
  type RunHandle,
  type RunReport,
  WatchdogCheck,
  type WatchdogQueue,
  QueuedCheck,
  queuedCheckKey,
  QUESTION_LIST_READ_MAX,
  TICKET_EVENT_READ_MAX,
  TICKET_LIST_READ_MAX,
  type TicketChange,
  type TicketFilter,
  type WorkTracker,
  type UpdateBranchResult,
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
import { FakeRunGate } from "./run-gate";
import { FakeWorkflowRunLogs } from "./workflow-run-logs";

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

/** Fake executor: runs complete on the next status() call unless scripted otherwise. */
export class InMemoryExecutor implements Executor {
  readonly started = new Map<string, RunRequest>();
  readonly reports = new Map<string, RunReport>();

  async start(req: RunRequest): Promise<RunHandle> {
    const parsed = RunRequest.parse(req);
    if (this.started.has(parsed.runId)) {
      // Idempotent by runId: a retried dispatch must not start a second run.
      return this.handleFor(parsed.runId);
    }
    this.started.set(parsed.runId, parsed);
    this.reports.set(parsed.runId, {
      runId: parsed.runId,
      status: "running",
      summary: null,
      pullRequestUrl: null,
      tokensIn: null,
      tokensOut: null,
      costUsd: null,
      costIsEstimate: false,
    });
    return this.handleFor(parsed.runId);
  }

  async status(handle: RunHandle): Promise<RunReport> {
    const report = this.reports.get(handle.runId);
    if (!report) throw new Error(`unknown run: ${handle.runId}`);
    return structuredClone(report);
  }

  async cancel(handle: RunHandle): Promise<void> {
    const report = this.reports.get(handle.runId);
    if (!report) throw new Error(`unknown run: ${handle.runId}`);
    if (report.status === "running" || report.status === "queued") report.status = "cancelled";
  }

  /** Test helper: finish a run. */
  complete(runId: string, patch: Partial<RunReport> = {}): void {
    const report = this.reports.get(runId);
    if (!report) throw new Error(`unknown run: ${runId}`);
    Object.assign(report, { status: "succeeded", ...patch });
  }

  private handleFor(runId: string): RunHandle {
    return { runId, externalId: `fake-${runId}`, url: null, executor: null };
  }
}

/** In-memory WatchdogQueue: holds checks until a test delivers them with `due`. */
export class InMemoryWatchdogQueue implements WatchdogQueue {
  readonly checks = new Map<string, WatchdogCheck>();

  async schedule(check: WatchdogCheck): Promise<"scheduled" | "duplicate"> {
    const parsed = WatchdogCheck.parse(check);
    if (this.checks.has(parsed.runId)) return "duplicate";
    this.checks.set(parsed.runId, parsed);
    return "scheduled";
  }

  /** The other queued checks, by their key. */
  readonly queued = new Map<string, QueuedCheck>();

  async scheduleCheck(check: QueuedCheck): Promise<"scheduled" | "duplicate"> {
    const parsed = QueuedCheck.parse(check);
    const key = queuedCheckKey(parsed);
    if (this.queued.has(key)) return "duplicate";
    this.queued.set(key, parsed);
    return "scheduled";
  }

  /** Test helper: queued checks due at `now`, earliest first; delivered ones are removed. */
  takeDue(now: Date): QueuedCheck[] {
    const due = [...this.queued.entries()]
      .filter(([, c]) => Date.parse(c.at) <= now.getTime())
      .sort(([, a], [, b]) => a.at.localeCompare(b.at));
    for (const [key] of due) this.queued.delete(key);
    return due.map(([, c]) => c);
  }

  /** Test helper: run IDs whose check is due at `now`, earliest first. */
  due(now: Date): string[] {
    return [...this.checks.values()]
      .filter((c) => Date.parse(c.at) <= now.getTime())
      .sort((a, b) => a.at.localeCompare(b.at))
      .map((c) => c.runId);
  }
}

export class InMemoryQuotaStore implements QuotaStore {
  private readonly readings = new Map<string, QuotaReading>();
  private readonly clears = new Map<string, QuotaClear>();

  async save(readings: QuotaReading[]): Promise<void> {
    for (const r of readings) this.readings.set(`${r.provider}_${r.window}`, structuredClone(r));
  }

  async latest(provider: ProviderKey): Promise<QuotaReading[]> {
    return structuredClone([...this.readings.values()].filter((r) => r.provider === provider));
  }

  async discard(
    provider: ProviderKey,
    readings: { window: QuotaWindow; takenAt: string }[],
    by: QuotaDiscard,
  ): Promise<QuotaClear[]> {
    const made: QuotaClear[] = [];
    for (const { window, takenAt } of readings) {
      const stored = this.readings.get(`${provider}_${window}`);
      const id = quotaClearId(provider, window, takenAt);
      if (!stored || stored.takenAt !== takenAt || stored.discarded || this.clears.has(id)) {
        continue;
      }
      stored.discarded = { ...by };
      const clear: QuotaClear = {
        id,
        provider,
        window,
        usedPct: stored.usedPct,
        readingTakenAt: takenAt,
        by: by.by,
        at: by.at,
      };
      this.clears.set(id, clear);
      made.push(structuredClone(clear));
    }
    return made;
  }

  async clearsSince(provider: ProviderKey, since: string, limit: number): Promise<QuotaClear[]> {
    return structuredClone(
      [...this.clears.values()]
        .filter((c) => c.provider === provider && c.at >= since)
        .sort((a, b) => b.at.localeCompare(a.at))
        .slice(0, limit),
    );
  }
}

/** In-memory OAuthGrantStore. Expired grants read as missing, like the real store. */
export class InMemoryOAuthGrantStore implements OAuthGrantStore {
  private readonly grants = new Map<string, OAuthGrant>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  async put(key: string, grant: OAuthGrant): Promise<void> {
    this.grants.set(key, structuredClone(grant));
  }

  async get(key: string): Promise<OAuthGrant | null> {
    return this.live(key);
  }

  async take(key: string): Promise<OAuthGrant | null> {
    // Read and delete without an await in between, so concurrent takes can't both win.
    const grant = this.live(key);
    this.grants.delete(key);
    return grant;
  }

  private live(key: string): OAuthGrant | null {
    const grant = this.grants.get(key);
    if (!grant || Date.parse(grant.expiresAt) <= this.now().getTime()) return null;
    return structuredClone(grant);
  }
}

/** In-memory CodeHost: repos count as installed once added with `install`. */
export class InMemoryCodeHost implements CodeHost {
  private readonly repos = new Map<string, Repo>();
  /** Workflow runs started with `dispatchWorkflow`, by run ID. */
  readonly workflowRuns = new Map<
    string,
    { repo: string; workflow: string; inputs: Record<string, string>; run: WorkflowRun }
  >();
  /** Test seam: make the next dispatches fail. */
  failDispatch: Error | null = null;
  /** Test seam: pull requests and what the host knows about them, by number. */
  readonly pullRequests = new Map<number, FakePullRequest>();
  requiredChecks: RequiredCheck[] = [];
  /** Test seam: file text by path (any ref). */
  readonly files = new Map<string, string>();
  /**
   * Test seam: one repo's own files, by `<repo, lower-cased>` then path; a repo listed here reads
   * only these (AI-113: the baseline source and the target differ). Others read `files`.
   */
  readonly repoFiles = new Map<string, Map<string, string>>();
  /** Test seam: repos with no commits yet (AI-113). */
  readonly emptyRepos = new Set<string>();
  /** Baselines proposed with `proposeFiles`, in order. */
  readonly baselineProposals: {
    fullName: string;
    proposal: BaselineProposal;
    opened: ProposedPullRequest;
  }[] = [];
  /** Test seam: answers to `readRepoSetting` by `<repo, lower-cased>#<subpath>`; others are 404. */
  readonly settings = new Map<string, RepoSettingRead>();
  /** Settings reads, in order (`<repo>#<subpath>`). */
  readonly settingReads: string[] = [];
  /** Merge calls that went through, in order. */
  readonly merges: { fullName: string; number: number; sha: string }[] = [];
  /** Test seam: make merge calls fail. */
  failMerge: Error | null = null;
  /** Test seam: head commits that don't contain the default branch yet (others do). */
  readonly behindDefault = new Set<string>();
  /**
   * Test seam (AI-607): head commits GitHub reports as conflicting with the default branch;
   * `getPullRequest` answers `conflicts: true` for them, false for the rest.
   */
  readonly conflictsWithDefault = new Set<string>();
  /** Test seam (AI-607): head commits whose conflict GitHub hasn't computed (`conflicts: null`). */
  readonly conflictsUnknown = new Set<string>();
  /** Branch updates that went through (`updateBranch`), in order. */
  readonly branchUpdates: { fullName: string; number: number; sha: string }[] = [];
  /** Test seam: PRs whose branch update conflicts with the default branch. */
  readonly conflicting = new Set<number>();
  /** Test seam: answers to `listCommitsBetween` by `<base>...<head>`; others are null (unknown). */
  readonly commitRanges = new Map<string, CommitRange>();
  /** Files proposed with `proposeFile`, in order. */
  readonly proposals: {
    fullName: string;
    proposal: FileProposal;
    opened: ProposedPullRequest;
  }[] = [];
  /** Test seam: make `proposeFile` fail. */
  failPropose: Error | null = null;
  /** Commits on docs PR branches (`commitDocs`, AI-740), in order. */
  readonly docsCommits: { fullName: string; commit: DocsCommit }[] = [];
  /** Branch tips by `<repo, lower-cased>#<branch>`; a default branch not set here is at `DEFAULT_TIP`. */
  readonly branches = new Map<string, string>();
  static readonly DEFAULT_TIP = "d".repeat(40);

  constructor(
    repos: Repo[] = [],
    private readonly now: () => Date = () => new Date(),
  ) {
    repos.forEach((r) => this.install(r));
  }

  install(repo: Repo): void {
    this.repos.set(repo.fullName.toLowerCase(), Repo.parse(repo));
  }

  uninstall(fullName: string): void {
    this.repos.delete(fullName.toLowerCase());
  }

  async getRepo(fullName: string): Promise<Repo | null> {
    if (!RepoName.safeParse(fullName).success) return null;
    const repo = this.repos.get(fullName.toLowerCase());
    return repo ? structuredClone(repo) : null;
  }

  async listInstalledRepos(): Promise<Repo[]> {
    return [...this.repos.values()]
      .map((r) => structuredClone(r))
      .sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  /** Test seam: each issued token's repo and whether it carried workflows write (AI-1281). */
  readonly issuedTokens: { repo: string; workflows: boolean }[] = [];

  async issueRepoToken(
    fullName: string,
    options: { workflows?: boolean } = {},
  ): Promise<RepoToken | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    this.issuedTokens.push({ repo: repo.fullName, workflows: options.workflows === true });
    return {
      token: `fake-token-${repo.fullName}${options.workflows ? "-workflows" : ""}`,
      expiresAt: new Date(this.now().getTime() + 60 * 60 * 1000).toISOString(),
      actor: "fake-app[bot]",
    };
  }

  async dispatchWorkflow(
    fullName: string,
    workflow: string,
    inputs: Record<string, string>,
  ): Promise<WorkflowDispatch | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    if (this.failDispatch) throw this.failDispatch;
    const id = String(this.workflowRuns.size + 1);
    const url = `${repo.url}/actions/runs/${id}`;
    this.workflowRuns.set(id, {
      repo: repo.fullName,
      workflow,
      inputs: { ...inputs },
      run: {
        id,
        name: workflow,
        trigger: "workflow_dispatch",
        status: "queued",
        conclusion: null,
        headBranch: repo.defaultBranch,
        headSha: "0000000",
        url,
      },
    });
    return { id, url };
  }

  async getWorkflowRun(fullName: string, runId: string): Promise<WorkflowRun | null> {
    const entry = this.workflowRuns.get(runId);
    if (!entry || entry.repo.toLowerCase() !== fullName.toLowerCase()) return null;
    return structuredClone(entry.run);
  }

  /** AI-1113, AI-1276: secrets check answers and runs waiting on a check (test seams). */
  readonly runGate = new FakeRunGate(this);
  readonly runGateAnswers = this.runGate.answers;
  readonly waitingRuns = this.runGate.waiting;
  answerRunGate: CodeHost["answerRunGate"] = (...a) => this.runGate.answer(...a);
  listWaitingRuns: CodeHost["listWaitingRuns"] = (...a) => this.runGate.list(...a);
  listRunGateEnvironments: CodeHost["listRunGateEnvironments"] = (...a) =>
    this.runGate.environments(...a);

  async cancelWorkflowRun(fullName: string, runId: string): Promise<void> {
    const run = await this.getWorkflowRun(fullName, runId);
    if (!run || run.status === "completed") return;
    this.workflowRuns.get(runId)!.run = { ...run, status: "completed", conclusion: "cancelled" };
  }

  async getPullRequestDetails(
    fullName: string,
    number: number,
  ): Promise<PullRequestDetails | null> {
    if (!(await this.getRepo(fullName))) return null;
    const pr = this.pullRequests.get(number);
    return pr ? structuredClone(pr.details ?? { body: "", mergedBy: null, mergedAt: null }) : null;
  }

  /** Seams: body writes (AI-665), open PRs `fakeOpenPrs(host)` (AI-730; App retitles AI-1310). */
  editPullRequestBody = (f: string, n: number, e: BodyEditor) => editFakeBody(this, f, n, e);
  listOpenPullRequestSummaries = (fullName: string) => listFakeOpenPrs(this, fullName);
  retitlePullRequest = (f: string, n: number, title: string) => retitleFakePr(this, f, n, title);

  /** AI-881: flips an open PR's `draft`. */
  setPullRequestDraft = (f: string, n: number, d: boolean) => prClose.setFakeDraft(this, f, n, d);

  getPullRequest = (f: string, n: number) => prClose.getFakePr(this, f, n);

  /** Seams: `fakeSupersession(host)` (AI-991); closes land in `closedWithComment`. */
  listChangedPatches = (f: string, n: number) => prClose.listFakePatches(this, f, n);
  mergeChangesNothing = (f: string, n: number, head: string) =>
    prClose.fakeMergeChangesNothing(this, f, n, head);
  closePullRequest = (f: string, n: number, head: string, comment: string) =>
    prClose.closeFakePullRequest(this, f, n, head, comment);

  async listChangedFiles(_fullName: string, number: number): Promise<Listing<ChangedFile>> {
    return structuredClone(this.pullRequests.get(number)?.files ?? { items: [], complete: true });
  }

  async listHeadChecks(
    _fullName: string,
    sha: string,
    names?: readonly string[],
  ): Promise<Listing<HeadCheck>> {
    const pr = [...this.pullRequests.values()].find((p) => p.pullRequest.headSha === sha);
    const stored = this.commitChecks.get(sha) ?? pr?.checks;
    return withPostedChecks(stored, this.postedChecks, sha, names);
  }

  /** Test seam: checks on a commit that is no PR's head (the default branch's tip), by sha. */
  readonly commitChecks = new Map<string, Listing<HeadCheck>>();

  /** Test seam: check annotations by check id. */
  readonly annotations = new Map<number, CheckAnnotation[]>();

  async checkAnnotations(_fullName: string, checkId: number): Promise<CheckAnnotation[] | null> {
    const found = this.annotations.get(checkId);
    return found ? structuredClone(found) : null;
  }

  /** Test seam: check ids `rerunCheck` started, in order; ids in `refuseRerun` are refused. */
  readonly reruns: number[] = [];
  readonly refuseRerun = new Set<number>();

  async rerunCheck(fullName: string, checkId: number): Promise<boolean> {
    if (!(await this.getRepo(fullName)) || this.refuseRerun.has(checkId)) return false;
    this.reruns.push(checkId);
    return true;
  }

  /** Test seam (AI-885): checks `postCheck` posted, in order. */
  readonly postedChecks: PostedCheck[] = [];

  async postCheck(fullName: string, sha: string, check: CommitCheck): Promise<boolean> {
    return postFakeCheck(this.postedChecks, await this.getRepo(fullName), sha, check);
  }

  /** Test seam (AI-831): comments per PR number, oldest first. */
  readonly prComments = new Map<number, FakeComment[]>();

  async reviewComment(
    fullName: string,
    number: number,
    marker: string,
    maxChars: number,
  ): Promise<string | null> {
    if (!(await this.getRepo(fullName))) return null;
    return fakeReviewComment(this.prComments.get(number), marker, maxChars);
  }

  /** Test seam (AI-982): PRs `markReviewDeferred` labelled, in order; refused when false. */
  readonly deferredPrs: number[] = [];
  acceptDeferral = true;

  async markReviewDeferred(fullName: string, number: number, comment: string): Promise<boolean> {
    return fakeMarkDeferred(this, await this.getRepo(fullName), number, comment);
  }

  readonly runLogs = new FakeWorkflowRunLogs(); // Test seam (AI-647): run logs and reads.
  workflowRunLog = (_repo: string, runId: string, max: number) => this.runLogs.read(runId, max);
  /** Test seam: check logs by check id. */
  readonly checkLogs = new Map<number, string>();

  async checkLog(_fullName: string, checkId: number, maxChars: number): Promise<string | null> {
    return this.checkLogs.get(checkId)?.slice(-maxChars) ?? null;
  }

  async listRequiredChecks(fullName: string): Promise<RequiredCheck[]> {
    return (await this.getRepo(fullName)) ? structuredClone(this.requiredChecks) : [];
  }

  static readonly APP_LOGIN = "andy-intelligence-control[bot]";
  /** Test seam (AI-633): commits pushed onto a proposal after the App's own (APP_LOGIN). */
  readonly pushedCommits = new Map<number, PullRequestCommit[]>();

  async listPullRequestCommits(
    _fullName: string,
    number: number,
  ): Promise<Listing<PullRequestCommit>> {
    const pr = this.pullRequests.get(number);
    if (pr) return structuredClone(pr.commits);
    const all = [...this.proposals, ...this.baselineProposals];
    if (!all.some((p) => p.opened.number === number)) return { items: [], complete: true };
    const own = {
      sha: number.toString(16).padStart(40, "0"),
      author: InMemoryCodeHost.APP_LOGIN,
      verified: true,
    };
    const pushed = structuredClone(this.pushedCommits.get(number) ?? []);
    return { items: [own, ...pushed], complete: true };
  }

  async readFile(fullName: string, path: string): Promise<string | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const own = this.repoFiles.get(repo.fullName.toLowerCase());
    return (own ?? this.files).get(path) ?? null;
  }

  async listFiles(fullName: string, dir: string): Promise<string[] | null> {
    if (!(await this.getRepo(fullName))) return null;
    // "" is the repo's root, as the code host lists it.
    const prefix = dir === "" ? "" : `${dir}/`;
    const names = [...this.files.keys()]
      .filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes("/"))
      .map((p) => p.slice(prefix.length));
    return names.length > 0 ? names.sort() : null;
  }

  async listTree(fullName: string): Promise<{ paths: string[]; truncated: boolean } | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const own = this.repoFiles.get(repo.fullName.toLowerCase());
    return { paths: [...(own ?? this.files).keys()].sort(), truncated: false };
  }

  async mergePullRequest(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<string | null> {
    if (this.failMerge) throw this.failMerge;
    const pr = this.pullRequests.get(number);
    if (!pr || pr.pullRequest.state !== "open") throw new Error("not mergeable");
    if (pr.pullRequest.headSha !== expectedHeadSha) throw new Error("head moved");
    pr.pullRequest.state = "merged";
    this.merges.push({ fullName, number, sha: expectedHeadSha });
    // A stable stand-in for the squash commit: the PR number, padded to a sha.
    return number.toString(16).padStart(40, "c");
  }

  async headContains(fullName: string, head: string): Promise<boolean | null> {
    if (!(await this.getRepo(fullName))) return null;
    return !this.behindDefault.has(head);
  }

  async updateBranch(
    fullName: string,
    number: number,
    expectedHeadSha: string,
  ): Promise<UpdateBranchResult> {
    if (!(await this.getRepo(fullName))) throw new Error(`the App isn't installed on ${fullName}`);
    const pr = this.pullRequests.get(number);
    if (!pr || pr.pullRequest.state !== "open") throw new Error("not open");
    if (pr.pullRequest.headSha !== expectedHeadSha) return "head_moved";
    if (this.conflicting.has(number)) return "conflict";
    this.branchUpdates.push({ fullName, number, sha: expectedHeadSha });
    return "updated";
  }

  async diffDigest(fullName: string, number: number): Promise<string | null> {
    if (!(await this.getRepo(fullName))) return null;
    const pr = this.pullRequests.get(number);
    if (!pr) return null;
    // A PR's own diff, unless a test sets one: the same files read as the same diff.
    return pr.diffDigest !== undefined ? pr.diffDigest : JSON.stringify(pr.files);
  }

  async listCommitsBetween(
    fullName: string,
    base: string,
    head: string,
  ): Promise<CommitRange | null> {
    if (!(await this.getRepo(fullName))) return null;
    const range = this.commitRanges.get(`${base}...${head}`);
    return range ? structuredClone(range) : null;
  }

  /** Test seam: proposals (by number) closed or merged since; others stay open. */
  readonly closedProposals = new Set<number>();
  /**
   * `closeProposal` (AI-633) and `closePullRequest` (AI-991) calls that closed, in order;
   * `failClose` makes either throw.
   */
  readonly closedWithComment: { fullName: string; number: number; comment: string }[] = [];
  failClose: Error | null = null;

  closeProposal = (f: string, n: number, head: string, msg: string) =>
    prClose.closeFakeProposal(this, InMemoryCodeHost.APP_LOGIN, f, n, head, msg);

  async listOpenPullRequests(
    fullName: string,
    headPrefix: string,
  ): Promise<ProposedPullRequest[] | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    // Single-file and baseline proposals alike (ADR-0202: an open baseline update PR).
    return [...this.proposals, ...this.baselineProposals]
      .filter(
        (p) =>
          p.fullName === repo.fullName &&
          p.opened.branch.startsWith(headPrefix) &&
          !this.closedProposals.has(p.opened.number),
      )
      .map((p) => structuredClone(p.opened))
      .reverse();
  }

  async commitDocs(fullName: string, commit: DocsCommit): Promise<boolean> {
    const repo = await this.getRepo(fullName);
    if (!repo) return false;
    if (this.failPropose) throw this.failPropose;
    const parsed = DocsCommit.parse(commit);
    if (!this.proposals.some((p) => p.proposal.branch === parsed.branch)) {
      throw new Error(`branch ${parsed.branch} doesn't exist`);
    }
    this.docsCommits.push({ fullName: repo.fullName, commit: parsed });
    return true;
  }

  async proposeFile(fullName: string, proposal: FileProposal): Promise<ProposedPullRequest | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    if (this.failPropose) throw this.failPropose;
    const parsed = FileProposal.parse(proposal);
    if (this.proposals.some((p) => p.proposal.branch === parsed.branch)) {
      throw new Error(`branch ${parsed.branch} already exists`);
    }
    const number = 1000 + this.proposals.length;
    const opened = { number, url: `${repo.url}/pull/${number}`, branch: parsed.branch };
    this.proposals.push({ fullName: repo.fullName, proposal: parsed, opened });
    return structuredClone(opened);
  }

  /** AI-947: `revertPullRequest`'s calls are in `fakeReverts(host)`. */
  revertPullRequest = (f: string, n: number, t: { title: string; body: string }) =>
    prClose.revertFakePr(this, f, n, t);

  async proposeFiles(
    fullName: string,
    proposal: BaselineProposal,
  ): Promise<ProposedPullRequest | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    if (this.failPropose) throw this.failPropose;
    const parsed = BaselineProposal.parse(proposal);
    if (this.emptyRepos.has(repo.fullName.toLowerCase())) throw new Error("the repo is empty");
    // Like the real host: a commit touching workflows needs the accepted permission.
    const workflow = parsed.files.find((f) => f.path.startsWith(".github/workflows/"));
    if (workflow && this.workflowsRefused.has(repo.fullName.toLowerCase())) {
      throw new Error(`refusing to allow an App to create ${workflow.path} without workflows`);
    }
    const taken = this.baselineProposals.some(
      (p) => p.fullName === repo.fullName && p.proposal.branch === parsed.branch,
    );
    if (taken) throw new Error(`branch ${parsed.branch} already exists`);
    const number = 3000 + this.baselineProposals.length;
    const opened = { number, url: `${repo.url}/pull/${number}`, branch: parsed.branch };
    this.baselineProposals.push({ fullName: repo.fullName, proposal: parsed, opened });
    return structuredClone(opened);
  }

  /** Test seam: repos (lower-cased) whose installation hasn't accepted the workflows permission. */
  readonly workflowsRefused = new Set<string>();
  /** Test seam: make `appAccess` throw. */
  failAppAccess: Error | null = null;

  async appAccess(fullName: string): Promise<AppAccess | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    if (this.failAppAccess) throw this.failAppAccess;
    const workflows = !this.workflowsRefused.has(repo.fullName.toLowerCase());
    return { workflows, acceptUrl: "https://github.com/settings/installations/1" };
  }

  /** Test seam: answers to `listDependencyAlerts` by `<repo, lower-cased>`; others have none. */
  readonly dependencyAlerts = new Map<string, DependencyAlertListing>();
  /** Test seam: make `listDependencyAlerts` throw. */
  failDependencyAlerts: Error | null = null;
  /** Alert reads, in order (repo names). */
  readonly dependencyAlertReads: string[] = [];

  async listDependencyAlerts(fullName: string): Promise<DependencyAlertListing | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    this.dependencyAlertReads.push(repo.fullName);
    if (this.failDependencyAlerts) throw this.failDependencyAlerts;
    return structuredClone(
      this.dependencyAlerts.get(repo.fullName.toLowerCase()) ?? {
        status: "ok",
        alerts: [],
        complete: true,
      },
    );
  }

  /** Test seam: answers to `listImageScanFindings` by `<repo, lower-cased>`; others have none. */
  readonly imageScans = new Map<string, ImageScanListing>();
  /** Test seam: make `listImageScanFindings` throw. */
  failImageScans: Error | null = null;
  /** Image scan reads, in order (repo names). */
  readonly imageScanReads: string[] = [];

  async listImageScanFindings(fullName: string): Promise<ImageScanListing | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    this.imageScanReads.push(repo.fullName);
    if (this.failImageScans) throw this.failImageScans;
    return structuredClone(this.imageScans.get(repo.fullName.toLowerCase()) ?? { status: "none" });
  }

  async readRepoSetting(fullName: string, subpath: string): Promise<RepoSettingRead | null> {
    assertSettingSubpath(subpath);
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const key = `${repo.fullName.toLowerCase()}#${subpath}`;
    this.settingReads.push(key);
    return structuredClone(this.settings.get(key) ?? { status: 404, data: null });
  }

  /** Settings writes that went through, in order (`<METHOD> <repo>#<subpath>` and the body). */
  readonly settingWrites: { key: string; body: unknown }[] = [];
  /** Test seam: answers to `writeRepoSetting` by `<repo, lower-cased>#<subpath>`; others are 200. */
  readonly writeAnswers = new Map<string, RepoSettingRead>();

  async writeRepoSetting(
    fullName: string,
    method: RepoSettingMethod,
    subpath: string,
    body?: unknown,
  ): Promise<RepoSettingRead | null> {
    assertSettingWrite(method, subpath, body);
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const key = `${repo.fullName.toLowerCase()}#${subpath}`;
    this.settingWrites.push({ key: `${method} ${key}`, body: structuredClone(body ?? null) });
    return structuredClone(this.writeAnswers.get(key) ?? { status: 200, data: {} });
  }

  /** Agent token writes that went through, in order (`<repo, lower-cased>#<target>`, value). */
  readonly agentTokenWrites: { key: string; value: string }[] = [];
  /** Test seam: answers to `writeAgentToken` by `<repo, lower-cased>#<target>`; others write. */
  readonly agentTokenAnswers = new Map<string, AgentTokenWrite>();

  async writeAgentToken(
    fullName: string,
    target: AgentTokenTarget,
    value: string,
  ): Promise<AgentTokenWrite | null> {
    AgentTokenTarget.parse(target);
    if (!value) throw new Error("empty token");
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const key = `${repo.fullName.toLowerCase()}#${target}`;
    const answer = this.agentTokenAnswers.get(key) ?? { result: "written" as const };
    if (answer.result === "written") {
      this.agentTokenWrites.push({ key, value });
      // Like the host: a written secret's name now reads back (never its value).
      const path = AGENT_TOKEN_SECRET_PATHS[target];
      this.settings.set(`${repo.fullName.toLowerCase()}#${path}`, { status: 200, data: {} });
    }
    return structuredClone(answer);
  }

  /** Repo-level token deletes that went through (`<repo, lower-cased>`), in order (AI-1274). */
  readonly agentTokenDeletes: string[] = [];
  /** Test seam: answers to `deleteAgentToken` by lower-cased repo; others delete. */
  readonly agentTokenDeleteAnswers = new Map<string, AgentTokenDelete>();

  async deleteAgentToken(fullName: string): Promise<AgentTokenDelete | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    const key = repo.fullName.toLowerCase();
    const answer = this.agentTokenDeleteAnswers.get(key) ?? { result: "deleted" as const };
    if (answer.result === "deleted") {
      this.agentTokenDeletes.push(key);
      this.settings.set(`${key}#${AGENT_TOKEN_SECRET_PATHS.repo}`, { status: 404, data: null });
    }
    return structuredClone(answer);
  }

  async branchSha(fullName: string, branch: string): Promise<string | null> {
    const repo = await this.getRepo(fullName);
    if (!repo) return null;
    if (this.emptyRepos.has(repo.fullName.toLowerCase())) return null;
    const tip = this.branches.get(`${repo.fullName.toLowerCase()}#${branch}`);
    if (tip) return tip;
    return branch === repo.defaultBranch ? InMemoryCodeHost.DEFAULT_TIP : null;
  }

  /** Release tags made with `createReleaseTag`, by `owner/repo#tag` (lowercased repo). */
  readonly tags = new Map<string, string>();

  async createReleaseTag(fullName: string, tag: string, sha: string): Promise<ReleaseTagResult> {
    if (!RELEASE_TAG_PATTERN.test(tag)) throw new Error("only vX.Y.Z tags are created");
    if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error("unexpected commit sha");
    const repo = await this.getRepo(fullName);
    if (!repo) throw new Error(`the App isn't installed on ${fullName}`);
    const key = `${repo.fullName.toLowerCase()}#${tag}`;
    const there = this.tags.get(key);
    if (there) return { result: "exists", sha: there };
    this.tags.set(key, sha);
    return { result: "created", sha };
  }
}

export interface FakePullRequest {
  pullRequest: PullRequest;
  files: Listing<ChangedFile>;
  checks: Listing<HeadCheck>;
  commits: Listing<PullRequestCommit>;
  /** Description and merge (AI-159); an empty body and no merge when unset. */
  details?: PullRequestDetails;
  /** `diffDigest`'s answer (AI-388); unset: derived from `files`. Null: the host can't say. */
  diffDigest?: string | null;
}

export * from "./exports.gen";
