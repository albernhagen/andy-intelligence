import {
  IDEATE_CHAT_LIMITS,
  WorkTrackerError,
  type ChatEvent,
  type EventActor,
  type IdeateChatDraft,
  type IdeateChatProposal,
  type IdeateChatTurnResult,
  type IdeateChatView,
  type WorkTracker,
} from "@andy/contracts";
import {
  DomainError,
  IDEATE_CHAT_SYSTEM,
  PROPOSE_EPIC_TOOL,
  epicFromChat,
  ideateChatIdea,
  ideateChatMessages,
  ideateChatTurnRefusal,
  requireCan,
  type BriefService,
  type IdeateResult,
  type IdeateService,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { storedChatTurn } from "./stored-chat";

/**
 * The ideate chat (AI-433, ADR-0180): one message from Andy, one streamed Claude turn through the
 * chat gateway (`ChatService`: run, spend reservation, settle) over the brief on the default
 * branch, then the conversation and the proposal Claude handed back are stored on the project as
 * a draft. Nothing is created until Andy records it (`record`: the epic and the spec PR, as a
 * submitted ideate result). Owner only, as ideate is. Nothing is fetched: the brief is read by
 * the control plane and sent as untrusted data.
 *
 * Caps (ADR-0028): `IDEATE_CHAT_LIMITS` per conversation (messages, characters, spend), the
 * gateway's per turn, one turn in flight per project, ideate's ideas per hour on recording.
 */

const OFF_NO_GATEWAY = "chat needs the spend ledger and the Claude API adapter";

export class IdeateChatService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly ideate: Pick<IdeateService, "recordChatTurn" | "clearChat" | "recordFromChat">,
    private readonly brief: Pick<BriefService, "merged">,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The conversation, the proposal to record and whether chat is on now. */
  async view(projectId: string, actor: EventActor): Promise<IdeateChatView> {
    const project = await this.ownProject(projectId, actor);
    const status = this.chat
      ? await this.chat.status(projectId, "ideate-chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    return { status, chat: project.ideateChat, draft: project.ideateDraft };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(projectId: string, actor: EventActor, message: string): Promise<void> {
    const project = await this.ownProject(projectId, actor);
    const refused = ideateChatTurnRefusal(project.ideateChat, message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. The first message is the idea. */
  async turn(
    projectId: string,
    actor: EventActor,
    message: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<IdeateChatTurnResult> {
    const project = await this.ownProject(projectId, actor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    const stored = project.ideateChat;
    const refused = ideateChatTurnRefusal(stored, message);
    if (refused) throw new DomainError("not_acceptable", refused);
    // Read fresh each turn: the brief may have been revised since the last round.
    const brief = await this.brief.merged(projectId);
    if ("problem" in brief) return { kind: "failed", reason: brief.problem };

    const idea = ideateChatIdea(stored, message);
    const current = project.ideateDraft?.proposal ?? null;
    const result = await storedChatTurn<IdeateChatProposal, IdeateChatDraft | null>({
      chat: this.chat,
      projectId,
      step: "ideate-chat",
      stored,
      message,
      system: IDEATE_CHAT_SYSTEM,
      outputTool: PROPOSE_EPIC_TOOL,
      hosts: [],
      messages: ideateChatMessages(stored, brief.text, current, message),
      limits: { ...IDEATE_CHAT_LIMITS, maxFetches: 0, fetchedPerTurn: 0, url: 0 },
      now: this.now,
      onEvent,
      parse: (input) => {
        const parsed = epicFromChat(input);
        return { output: parsed.proposal, problem: parsed.problem };
      },
      record: async (expectedRev, chat, proposal) => {
        const written = await this.ideate.recordChatTurn(
          projectId,
          expectedRev,
          chat,
          proposal ? { proposal: proposal.output, idea, runId: proposal.runId } : null,
        );
        return { stored: written.stored, value: written.draft };
      },
      silentReply: "I updated the proposal.",
      droppedReason:
        "the chat was started over or the proposal was recorded while Claude answered, so this reply was dropped",
      changedReason: "the shape-an-idea chat changed just now: send it again",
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

  /** Starts over: the conversation and its proposal go; nothing was created. */
  async clear(projectId: string, actor: EventActor): Promise<void> {
    await this.ideate.clearChat(projectId, actor);
  }

  /** Records the proposal: the epic in Ideas and its spec draft PR; then the conversation goes. */
  async record(projectId: string, actor: EventActor): Promise<IdeateResult> {
    return this.ideate.recordFromChat(projectId, actor);
  }

  private async ownProject(projectId: string, actor: EventActor) {
    requireCan(actor, "start_run", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    return project;
  }
}
