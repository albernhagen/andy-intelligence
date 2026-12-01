import {
  REFINE_CHAT_LIMITS,
  WorkTrackerError,
  notFound,
  type ChatEvent,
  type CodeHost,
  type EventActor,
  type Project,
  type RefineChatApplyResult,
  type RefineChatDraft,
  type RefineChatProposal,
  type RefineChatTurnResult,
  type RefineChatView,
  type Ticket,
  type WorkTracker,
} from "@andy/contracts";
import {
  BRIEF_PATH,
  DomainError,
  PROPOSE_REFINEMENT_TOOL,
  REFINE_CHAT_SYSTEM,
  refineChatMessages,
  refineChatTurnRefusal,
  refinementFromChat,
  requireCan,
  type RefineChatContext,
  type RefineChats,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { OFF_NO_GATEWAY } from "./milestone-interview-service";
import { storedChatTurn } from "./stored-chat";

/**
 * The refine chat (AI-436, ADR-0187): one message from Andy, one streamed Claude turn through
 * the chat gateway (`ChatService`: run, spend reservation, settle) over the ticket, the brief,
 * the architecture overview and the repo's file list, then the conversation and the proposal
 * Claude handed back (the ticket's fields and the gaps still open) are stored on the project as
 * a draft. Nothing changes on the ticket until Andy applies (`apply`: through the refine gate).
 * Owner only. Claude gets no repo tools and fetches nothing: the control plane reads the
 * context and sends it as untrusted data.
 *
 * Caps (ADR-0028): `REFINE_CHAT_LIMITS` per conversation (messages, characters, spend) and per
 * turn (context sizes), the gateway's per turn, one turn in flight per project, one refine chat
 * per project at a time, at most four code-host reads a turn.
 */

/** Where the architecture overview may live, most likely first; the first on the file list wins. */
const ARCHITECTURE_PATHS = [
  "docs/architecture/ARCHITECTURE.md",
  "docs/ARCHITECTURE.md",
  "ARCHITECTURE.md",
];

export class RefineChatService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "getTicket" | "listQuestions">,
    private readonly chats: Pick<RefineChats, "recordTurn" | "clear" | "apply" | "problem">,
    /** Null: GitHub isn't connected; a turn still runs, with the ticket alone. */
    private readonly codeHost: Pick<CodeHost, "getRepo" | "readFile" | "listTree"> | null,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** This ticket's conversation and proposal, whether chat is on, and whether it can be refined now. */
  async view(projectId: string, ticketId: string, actor: EventActor): Promise<RefineChatView> {
    const { project, problem } = await this.own(projectId, ticketId, actor);
    const status = this.chat
      ? await this.chat.status(projectId, "refine-chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    const stored = project.refineChat;
    if (!stored || stored.ticketId === ticketId) {
      return {
        status,
        problem,
        chat: stored?.chat ?? null,
        draft: stored?.draft ?? null,
        busyWith: null,
      };
    }
    const other = await this.tracker.getTicket(projectId, stored.ticketId);
    return {
      status,
      problem,
      chat: null,
      draft: null,
      busyWith: {
        ticketId: stored.ticketId,
        key: other?.key ?? "another ticket",
        title: other?.title ?? "",
      },
    };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(
    projectId: string,
    ticketId: string,
    actor: EventActor,
    message: string,
  ): Promise<void> {
    const { project, ticket, problem } = await this.own(projectId, ticketId, actor);
    await this.refuse(project, ticket, problem, message);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. */
  async turn(
    projectId: string,
    ticketId: string,
    actor: EventActor,
    message: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<RefineChatTurnResult> {
    const { project, ticket, problem } = await this.own(projectId, ticketId, actor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    await this.refuse(project, ticket, problem, message);
    const stored = project.refineChat;
    // Read fresh each turn: the ticket, the brief and the repo may have changed since the last round.
    const context = await this.context(project, ticket);

    const result = await storedChatTurn<RefineChatProposal, RefineChatDraft | null>({
      chat: this.chat,
      projectId,
      step: "refine-chat",
      stored: stored?.chat ?? null,
      message,
      system: REFINE_CHAT_SYSTEM,
      outputTool: PROPOSE_REFINEMENT_TOOL,
      hosts: [],
      messages: refineChatMessages(
        stored?.chat ?? null,
        context,
        stored?.draft?.proposal ?? null,
        message,
      ),
      limits: { ...REFINE_CHAT_LIMITS, maxFetches: 0, fetchedPerTurn: 0, url: 0 },
      now: this.now,
      onEvent,
      parse: (input) => {
        const parsed = refinementFromChat(input);
        return { output: parsed.proposal, problem: parsed.problem };
      },
      record: async (expectedRev, chat, proposal) => {
        const written = await this.chats.recordTurn(
          projectId,
          ticketId,
          expectedRev,
          chat,
          proposal
            ? {
                proposal: proposal.output,
                runId: proposal.runId,
                ticketUpdatedAt: ticket.updatedAt,
              }
            : null,
        );
        return { stored: written.stored, value: written.draft };
      },
      silentReply: "I updated the proposal.",
      droppedReason:
        "the refine chat was started over or applied while Claude answered, so this reply was dropped",
      changedReason: "the refine chat changed just now: send it again",
    });
    if (result.kind !== "done") return result;
    return {
      kind: "done",
      reply: result.reply,
      stop: result.stop,
      chat: result.chat,
      draft: result.value,
      draftProblem: result.problem,
    };
  }

  /** Andy applies the proposal to the ticket (the web's Apply button); then the chat is removed. */
  async apply(
    projectId: string,
    ticketId: string,
    actor: EventActor,
  ): Promise<RefineChatApplyResult> {
    await this.own(projectId, ticketId, actor);
    return this.chats.apply(projectId, ticketId, actor);
  }

  /** Starts over: the conversation and its proposal go; the ticket is untouched. */
  async clear(projectId: string, ticketId: string, actor: EventActor): Promise<void> {
    await this.own(projectId, ticketId, actor);
    await this.chats.clear(projectId, ticketId, actor);
  }

  private async refuse(
    project: Project,
    ticket: Ticket,
    problem: string | null,
    message: string,
  ): Promise<void> {
    if (problem) throw new DomainError("not_acceptable", problem);
    const stored = project.refineChat;
    if (stored && stored.ticketId !== ticket.id) {
      const other = await this.tracker.getTicket(project.id, stored.ticketId);
      const name = other ? `${other.key}: ${other.title}` : "another ticket";
      throw new DomainError(
        "not_acceptable",
        `a refine chat for ${name} is under way: apply it or start it over first (one at a time)`,
      );
    }
    const refused = refineChatTurnRefusal(stored?.chat ?? null, message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  /**
   * What Claude reads besides the conversation. The repo's part is best effort: a repo that
   * can't be read leaves it out (Claude is told "none to read"), never fails the turn.
   */
  private async context(project: Project, ticket: Ticket): Promise<RefineChatContext> {
    const [epic, answered] = await Promise.all([
      ticket.parentId ? this.tracker.getTicket(project.id, ticket.parentId) : null,
      this.tracker.listQuestions({ ticketId: ticket.id, status: "answered" }),
    ]);
    const base = {
      ticket,
      epic: epic ? { key: epic.key, title: epic.title, outcome: epic.outcome } : null,
      answered: answered.map((q) => ({ text: q.text, answer: q.answer })),
    };
    const none = { ...base, brief: null, architecture: null, files: null };
    const repoName = project.repos[0];
    if (!this.codeHost || !repoName) return none;
    try {
      const repo = await this.codeHost.getRepo(repoName);
      if (!repo) return none;
      const ref = repo.defaultBranch;
      const files = await this.codeHost.listTree(repo.fullName, ref);
      const has = (path: string) => !files || files.paths.includes(path);
      const overview = ARCHITECTURE_PATHS.find(has);
      const [brief, architecture] = await Promise.all([
        has(BRIEF_PATH) ? this.codeHost.readFile(repo.fullName, BRIEF_PATH, ref) : null,
        overview ? this.codeHost.readFile(repo.fullName, overview, ref) : null,
      ]);
      return { ...base, brief, architecture, files };
    } catch (err) {
      console.log(
        JSON.stringify({
          severity: "WARNING",
          message: "refine chat couldn't read the repo",
          component: "refine-chat",
          project: project.id,
          error: String(err).slice(0, 300),
        }),
      );
      return none;
    }
  }

  private async own(projectId: string, ticketId: string, actor: EventActor) {
    requireCan(actor, "start_run", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const ticket = await this.tracker.getTicket(projectId, ticketId);
    if (!ticket) throw notFound("ticket", ticketId);
    return { project, ticket, problem: await this.chats.problem(ticket) };
  }
}
