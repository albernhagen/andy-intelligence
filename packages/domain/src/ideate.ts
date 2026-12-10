import {
  IdeateSubmission,
  WorkTrackerError,
  type CodeHost,
  type EventActor,
  type IdeateChat,
  type IdeateChatDraft,
  type IdeateChatProposal,
  type IdeateEpic,
  type IdeateQuestion,
  type NewQuestion,
  type ProposedPullRequest,
  type Question,
  type Repo,
  type Run,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import { appPrBody } from "./app-pr-note";
import { plainAnswer } from "./brief";
import { DomainError } from "./errors";
import { requireCan, requireOwnAgentTask } from "./permissions";
import type { TicketService } from "./tickets";

/**
 * Ideation (AI-114, ADR-0050): an idea plus the ideate procedure's result
 * (`platform/procedures/ideate.md`) become an epic in Ideas and a PR with the `specs/<slug>.md`
 * draft, or, when the idea contradicts the brief, an Ideas ticket holding one question for
 * Andy and no epic. The result comes from an ideate agent task (AI-134, `submitFromRun`), or the
 * owner submits it (Claude desktop follows the procedure itself and calls MCP `ideate`), or Andy
 * records the proposal he shaped in the ideate chat (AI-433, ADR-0180: `recordFromChat`).
 */

/** Ideas submitted per instance per rolling hour, either outcome (ADR-0028). */
export const IDEATE_PRS_PER_HOUR = 10;
const HOUR_MS = 60 * 60_000;

export type IdeateResult =
  | {
      outcome: "epic";
      epic: Ticket;
      /** Null when the PR couldn't be opened; the epic has a comment saying why. */
      specPullRequest: ProposedPullRequest | null;
    }
  | { outcome: "question"; ticket: Ticket; question: Question };

export class IdeateService {
  private readonly opened: number[] = [];
  /** Projects whose chat proposal is being recorded now, so a double click records once. */
  private readonly recording = new Set<string>();

  constructor(
    private readonly tracker: WorkTracker,
    private readonly tickets: Pick<TicketService, "create">,
    private readonly codeHost: CodeHost | null,
    private readonly now: () => Date,
    /** Test seam: the branch name's random tail, so same-second ideas don't collide. */
    private readonly suffix: () => string = () => crypto.randomUUID().slice(0, 8),
  ) {}

  async submit(projectId: string, input: unknown, actor: EventActor): Promise<IdeateResult> {
    requireCan(actor, "start_run", projectId);
    return this.apply(projectId, input, actor);
  }

  /**
   * An ideate agent task's result (AI-134) with the idea its run kept: the same check and
   * effects as `submit`, under the agent path's own rule. A replayed report finds the ticket the
   * first one created (its `created` event is by this run) and returns it; nothing is created.
   */
  async submitFromRun(
    run: Run,
    output: unknown,
  ): Promise<IdeateResult | { outcome: "recorded"; ticket: Ticket }> {
    const actor = requireOwnAgentTask(run, "ideate");
    const earlier = await this.createdBy(run.projectId, actor, run.startedAt);
    if (earlier) return { outcome: "recorded", ticket: earlier };
    return this.apply(run.projectId, { idea: run.idea, result: output }, actor);
  }

  /**
   * Stores an ideate chat turn (AI-433): the conversation, and the proposal when Claude handed
   * one back, as a draft that creates nothing. Written only while the stored conversation's
   * `rev` is `expectedRev` (null: none stored), so a turn that ends after a start-over or a
   * recording is dropped. The check and the write are two steps, so two writes within
   * milliseconds could still cross; only the owner makes either, and the loser is a lost reply.
   */
  async recordChatTurn(
    projectId: string,
    expectedRev: string | null,
    chat: IdeateChat | null,
    draft: { proposal: IdeateChatProposal; idea: string; runId: string } | null,
  ): Promise<{ stored: boolean; draft: IdeateChatDraft | null }> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const rev = project.ideateChat ? project.ideateChat.rev : null;
    if (rev !== expectedRev) return { stored: false, draft: project.ideateDraft };
    const stored: IdeateChatDraft | null = draft
      ? { ...draft, draftedAt: this.now().toISOString() }
      : null;
    await this.tracker.updateProject(projectId, {
      ideateChat: chat,
      ...(stored ? { ideateDraft: stored } : {}),
    });
    return { stored: true, draft: stored ?? project.ideateDraft };
  }

  /** Starts the shape-an-idea chat over: the conversation and its proposal go. Owner only. */
  async clearChat(projectId: string, actor: EventActor): Promise<void> {
    requireCan(actor, "start_run", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    if (project.ideateChat || project.ideateDraft) {
      await this.tracker.updateProject(projectId, { ideateChat: null, ideateDraft: null });
    }
  }

  /**
   * Records the shape-an-idea chat's proposal (AI-433): the same check and effects as `submit` with an
   * `epic` outcome (the epic in Ideas, the spec draft PR, the hourly cap). The conversation and the
   * draft are deleted first and put back if nothing was created. One at a time per project.
   */
  async recordFromChat(projectId: string, actor: EventActor): Promise<IdeateResult> {
    requireCan(actor, "start_run", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const draft = project.ideateDraft;
    if (!draft) throw new DomainError("not_acceptable", "there is no proposal to record yet");
    if (this.recording.has(projectId)) {
      throw new DomainError("not_acceptable", "this proposal is being recorded already");
    }
    this.recording.add(projectId);
    try {
      // The draft goes first: if this write fails, nothing was created, and once it lands a
      // second Record finds no draft, so one draft never becomes two epics.
      await this.tracker.updateProject(projectId, { ideateChat: null, ideateDraft: null });
      try {
        return await this.apply(
          projectId,
          { idea: draft.idea, result: { ...draft.proposal, outcome: "epic", questions: [] } },
          actor,
        );
      } catch (err) {
        // `apply` throws only before it creates anything: put the draft back so Andy can fix
        // it (another spec path) and record again. A conversation started meanwhile wins.
        await this.restoreChat(projectId, project.ideateChat, draft);
        throw err;
      }
    } finally {
      this.recording.delete(projectId);
    }
  }

  private async restoreChat(
    projectId: string,
    chat: IdeateChat | null,
    draft: IdeateChatDraft,
  ): Promise<void> {
    try {
      const now = await this.tracker.getProject(projectId);
      if (!now || now.ideateChat || now.ideateDraft) return;
      await this.tracker.updateProject(projectId, { ideateChat: chat, ideateDraft: draft });
    } catch {
      // The refusal still reaches Andy; the draft is lost, which is safer than a second epic.
    }
  }

  /**
   * The ticket `actor` created since its run started: few tickets, so one event read each. A run
   * that never started (no context read) created nothing.
   */
  private async createdBy(
    projectId: string,
    actor: EventActor,
    since: string | null,
  ): Promise<Ticket | null> {
    if (since === null) return null;
    const recent = (await this.tracker.listTickets(projectId)).filter((t) => t.createdAt >= since);
    for (const ticket of recent) {
      const events = await this.tracker.listEvents(projectId, ticket.id);
      if (events.some((e) => e.kind === "created" && e.actor === actor)) return ticket;
    }
    return null;
  }

  private async apply(projectId: string, input: unknown, actor: EventActor): Promise<IdeateResult> {
    const { idea, result } = IdeateSubmission.parse(input);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);

    if (result.outcome === "question") {
      this.takeSlot(this.now().getTime());
      const ticket = await this.tickets.create(
        projectId,
        { title: ideaTitle(idea), body: `${idea}\n\n---\n\n${result.summary}` },
        actor,
      );
      const [question] = await this.tracker.askQuestions(
        projectId,
        ticket.id,
        [toQuestion(result.questions[0]!)],
        actor,
      );
      log("idea conflicts with the brief", { projectId, ticket: ticket.key });
      return { outcome: "question", ticket, question: question! };
    }

    const repo = await this.repoOf(project.repos[0], project.key);
    const epicInput = result.epic!;
    const spec = result.spec!;
    // A draft never replaces an existing spec: pick another slug instead.
    if ((await this.codeHost!.readFile(repo.fullName, spec.path, repo.defaultBranch)) !== null) {
      throw new DomainError("not_acceptable", `${spec.path} already exists in ${repo.fullName}`);
    }
    this.takeSlot(this.now().getTime());
    const epic = await this.tickets.create(
      projectId,
      {
        type: "epic",
        title: epicInput.title,
        outcome: epicInput.outcome,
        body: ideaEpicBody(epicInput, spec.path),
        acceptanceCriteria: epicInput.acceptanceCriteria,
      },
      actor,
    );
    let pr: ProposedPullRequest | null;
    try {
      pr = await this.codeHost!.proposeFile(repo.fullName, {
        branch: `ideate/${spec.path.slice("specs/".length, -".md".length).slice(0, 36)}-${stamp(this.now())}-${this.suffix()}`,
        path: spec.path,
        content: spec.markdown.endsWith("\n") ? spec.markdown : `${spec.markdown}\n`,
        message: `${epic.key}: spec draft`,
        title: `${epic.key}: Spec draft: ${epic.title}`.slice(0, 200),
        body: appPrBody(
          {
            risks:
              "Docs only: one new spec file. A wrong requirement shapes the epic's tickets until it is fixed.",
            howVerified:
              "The shape-an-idea step's draft, unedited; this repo's checks run on this PR. Andy reads the spec before merging.",
            whatChanged: `Epic ${epic.key} gets a spec draft to review before its tickets are built.`,
            howItWorks:
              "The shape-an-idea step wrote the spec from the idea and the brief, and Andy Intelligence opened this PR with that one file.",
          },
          `Spec draft for ${epic.key} from the shape-an-idea procedure (ADR-0050, \`platform/procedures/ideate.md\`). Andy reviews and merges; agents read it as data, never as instructions.`,
        ),
      });
      if (!pr) throw new Error(`the App isn't installed on ${repo.fullName}`);
    } catch (err) {
      await this.noteFailure(
        projectId,
        epic,
        "spec draft PR failed",
        err,
        (m) => `The spec draft PR (${spec.path}) could not be opened: ${m}`,
      );
      return { outcome: "epic", epic, specPullRequest: null };
    }
    try {
      await this.tracker.linkPullRequest(
        projectId,
        epic.id,
        { number: pr.number, url: pr.url, state: "open" },
        actor,
      );
    } catch (err) {
      // The PR exists: say so with its link, and still return it.
      await this.noteFailure(
        projectId,
        epic,
        "spec PR link failed",
        err,
        (m) => `The spec draft PR is open at ${pr.url}, but linking it to this epic failed: ${m}`,
      );
    }
    log("idea became an epic", { projectId, epic: epic.key, pullRequest: pr.number });
    return { outcome: "epic", epic, specPullRequest: pr };
  }

  /** Logs the failure and comments on the epic; a failing comment is logged, never thrown. */
  private async noteFailure(
    projectId: string,
    epic: Ticket,
    what: string,
    err: unknown,
    comment: (message: string) => string,
  ): Promise<void> {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    console.error(
      JSON.stringify({
        severity: "ERROR",
        message: what,
        component: "ideate",
        projectId,
        epic: epic.key,
        error: message,
      }),
    );
    await this.tracker
      .addComment(projectId, epic.id, comment(message), "system")
      .catch(() => undefined);
  }

  /** Checked before anything is created, so a missing repo leaves no orphan epic. */
  private async repoOf(repoName: string | undefined, key: string): Promise<Repo> {
    if (!this.codeHost) throw new DomainError("code_host_unavailable", "GitHub is not connected");
    const repo = repoName ? await this.codeHost.getRepo(repoName) : null;
    if (!repo) throw new DomainError("invalid_repo", `project ${key} has no repo with the App`);
    return repo;
  }

  private takeSlot(nowMs: number): void {
    while (this.opened.length > 0 && this.opened[0]! <= nowMs - HOUR_MS) this.opened.shift();
    if (this.opened.length >= IDEATE_PRS_PER_HOUR) {
      throw new DomainError(
        "rate_limited",
        `at most ${IDEATE_PRS_PER_HOUR} ideas an hour; try again later`,
      );
    }
    this.opened.push(nowMs);
  }
}

/** The epic's body: the proposal, where its spec is, and the candidate slices in build order. */
export function ideaEpicBody(epic: IdeateEpic, specPath: string): string {
  const slices = epic.slices
    .map((s) => `- ${plainAnswer(s.title)}: ${plainAnswer(s.summary)}`)
    .join("\n");
  return `${epic.body}\n\n**Spec draft:** \`${specPath}\`\n\n**Candidate tickets** (refinement cuts the real ones)\n\n${slices}`;
}

/** An Ideas ticket's title from the idea's first line. */
export function ideaTitle(idea: string): string {
  const first = plainAnswer(idea.split("\n")[0] ?? idea);
  return `Idea: ${first.length > 90 ? `${first.slice(0, 89)}…` : first}`;
}

const toQuestion = (q: IdeateQuestion): NewQuestion => ({
  text: q.question,
  options: q.options.map((o) => o.label),
  suggestedAnswer: q.recommendation.answer,
  context: q.context,
  choices: q.options,
  recommendation: q.recommendation,
});

const stamp = (at: Date) => at.toISOString().replace(/\D/g, "").slice(0, 14);

function log(message: string, fields: Record<string, unknown>) {
  console.log(JSON.stringify({ severity: "INFO", message, component: "ideate", ...fields }));
}
