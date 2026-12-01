import {
  BRIEF_CHAT_LIMITS,
  WorkTrackerError,
  type BriefChat,
  type BriefChatFetch,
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
  chatFetches,
  draftFromChat,
  requireCan,
  type BriefService,
} from "@andy/domain";
import { randomUUID } from "node:crypto";
import type { ChatService, ChatTurnOutcome } from "./chat-service";

/**
 * The brief chat (AI-421, ADR-0172): one message from Andy, one streamed Claude turn through the
 * chat gateway (`ChatService`: run, spend reservation, settle), then the conversation and the
 * draft Claude handed back are stored on the project. Owner only, as the brief's write is.
 *
 * Caps (ADR-0028): `BRIEF_CHAT_LIMITS` per conversation (messages, characters, spend), the
 * gateway's per turn, one turn in flight per project. A failed turn stores nothing but its spend,
 * so Andy can send the same message again.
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

    // A first turn stores an empty conversation before the call, so its spend has a place to
    // land if it fails, and a start-over or a proposed brief during the turn changes `rev`.
    const sentAt = this.now().toISOString();
    const prior: BriefChat = stored ?? {
      messages: [],
      spentMicroUsd: 0,
      startedAt: sentAt,
      updatedAt: sentAt,
      rev: randomUUID(),
    };
    if (!stored && !(await this.brief.recordChatTurn(projectId, null, prior, null)).stored) {
      throw new DomainError("run_limit", "the brief chat changed just now: send it again");
    }
    /** Removes the empty conversation a first turn stored, when the turn left nothing in it. */
    const dropEmpty = async () => {
      if (!stored) await this.brief.recordChatTurn(projectId, prior.rev, null, null);
    };

    const hosts = briefChatHosts(prior, message);
    const current = project.briefDraft?.output ?? null;
    const fetched: BriefChatFetch[] = [];
    let outcome: ChatTurnOutcome;
    try {
      outcome = await this.chat.turn({
        projectId,
        step: "brief-chat",
        system: BRIEF_CHAT_SYSTEM,
        messages: briefChatMessages(prior, current, hosts, message),
        fetchHosts: hosts,
        maxOutputTokens: BRIEF_CHAT_LIMITS.maxOutputTokens,
        maxFetches: BRIEF_CHAT_LIMITS.maxFetches,
        maxMicroUsd: BRIEF_CHAT_LIMITS.maxMicroUsd - prior.spentMicroUsd,
        outputTool: PROPOSE_DRAFT_TOOL,
        onEvent: (event) => {
          if (event.type === "fetch" && fetched.length < BRIEF_CHAT_LIMITS.fetchedPerTurn) {
            fetched.push({ url: event.url.slice(0, BRIEF_CHAT_LIMITS.url), ok: event.ok });
          }
          onEvent(event);
        },
      });
    } catch (err) {
      await dropEmpty();
      throw err;
    }
    if (outcome.kind === "off") {
      await dropEmpty();
      return { kind: "off", reason: outcome.reason };
    }

    const spent = prior.spentMicroUsd + outcome.spentMicroUsd;
    const at = this.now().toISOString();
    if (outcome.kind === "failed") {
      // Nothing stored but the spend, so the caps still see it and Andy can resend.
      if (outcome.spentMicroUsd > 0) {
        await this.brief.recordChatTurn(
          projectId,
          prior.rev,
          { ...prior, spentMicroUsd: spent, updatedAt: at, rev: randomUUID() },
          null,
        );
      } else {
        await dropEmpty();
      }
      return { kind: "failed", reason: outcome.reason };
    }

    const proposed = draftFromChat(outcome.toolInput, current, [...chatFetches(prior), ...fetched]);
    const reply =
      outcome.text.trim().slice(0, BRIEF_CHAT_LIMITS.reply) ||
      (proposed.output ? "I updated the draft." : "(No reply.)");
    const chat: BriefChat = {
      messages: [
        ...prior.messages,
        { role: "user", text: message, at: sentAt, runId: null, fetched: [] },
        { role: "assistant", text: reply, at, runId: outcome.run.id, fetched },
      ],
      spentMicroUsd: spent,
      startedAt: prior.startedAt,
      updatedAt: at,
      rev: randomUUID(),
    };
    const written = await this.brief.recordChatTurn(
      projectId,
      prior.rev,
      chat,
      proposed.output ? { output: proposed.output, runId: outcome.run.id } : null,
    );
    if (!written.stored) {
      return {
        kind: "failed",
        reason:
          "the chat was started over or the brief was proposed while Claude answered, so this reply was dropped",
      };
    }
    return {
      kind: "done",
      reply,
      stop: outcome.stop,
      chat,
      draft: written.draft,
      draftProblem: proposed.problem,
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
