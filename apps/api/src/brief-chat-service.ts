import {
  BRIEF_CHAT_LIMITS,
  WorkTrackerError,
  type BriefChatTurnResult,
  type BriefChatView,
  type ChatEvent,
  type EventActor,
  type WorkTracker,
} from "@andy/contracts";
import {
  BRIEF_CHAT_SYSTEM,
  DomainError,
  PROPOSE_DRAFT_TOOL,
  briefChatHosts,
  briefChatMessages,
  briefChatRefusal,
  draftFromChat,
  requireCan,
  type BriefService,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { storedChatTurn } from "./stored-chat";

/**
 * The brief chat (AI-421, ADR-0172): one message from Andy, one streamed Claude turn through the
 * chat gateway (`ChatService`: run, spend reservation, settle), then the conversation and the
 * draft Claude handed back are stored on the project. Owner only, as the brief's write is.
 *
 * Caps (ADR-0028): `BRIEF_CHAT_LIMITS` per conversation (messages, characters, spend), the
 * gateway's per turn, one turn in flight per project. The turn itself is `storedChatTurn`.
 */

const OFF_NO_GATEWAY = "chat needs the spend ledger and the Claude API adapter";

export class BriefChatService {
  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject">,
    private readonly brief: Pick<BriefService, "recordChatTurn" | "clearChat">,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The conversation, the latest draft and whether chat is on now. */
  async view(projectId: string, actor: EventActor): Promise<BriefChatView> {
    const project = await this.ownProject(projectId, actor);
    const status = this.chat
      ? await this.chat.status(projectId, "brief-chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    return { status, chat: project.briefChat, draft: project.briefDraft };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(projectId: string, actor: EventActor, message: string): Promise<void> {
    const project = await this.ownProject(projectId, actor);
    const refused = briefChatRefusal(project.briefChat, message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  /** Runs one turn; `onEvent` gets reply text and fetches as they stream. */
  async turn(
    projectId: string,
    actor: EventActor,
    message: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<BriefChatTurnResult> {
    const project = await this.ownProject(projectId, actor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    const stored = project.briefChat;
    const refused = briefChatRefusal(stored, message);
    if (refused) throw new DomainError("not_acceptable", refused);

    const hosts = briefChatHosts(stored, message);
    const current = project.briefDraft?.output ?? null;
    // AI-502: answers given after this point missed the turn's prompt; the record carries them.
    const since = this.now().toISOString();
    const result = await storedChatTurn({
      chat: this.chat,
      projectId,
      step: "brief-chat",
      stored,
      message,
      system: BRIEF_CHAT_SYSTEM,
      outputTool: PROPOSE_DRAFT_TOOL,
      hosts,
      messages: briefChatMessages(stored, current, hosts, message, project.briefDraft),
      limits: BRIEF_CHAT_LIMITS,
      now: this.now,
      onEvent,
      parse: (input, fetched) => draftFromChat(input, current, fetched),
      record: async (expectedRev, chat, draft) => {
        const written = await this.brief.recordChatTurn(projectId, expectedRev, chat, draft, since);
        return { stored: written.stored, value: written.draft };
      },
      silentReply: "I updated the draft.",
      droppedReason:
        "the chat was started over or the brief was proposed while Claude answered, so this reply was dropped",
      changedReason: "the brief chat changed just now: send it again",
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

  /** Starts over: the conversation goes, the draft stays. */
  async clear(projectId: string, actor: EventActor): Promise<void> {
    await this.brief.clearChat(projectId, actor);
  }

  private async ownProject(projectId: string, actor: EventActor) {
    requireCan(actor, "submit_brief", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    return project;
  }
}
