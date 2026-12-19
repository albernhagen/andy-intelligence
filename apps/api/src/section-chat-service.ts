import {
  SECTION_CHAT_LIMITS,
  WorkTrackerError,
  type ChatEvent,
  type EventActor,
  type SectionChatEditsInput,
  type SectionChatProposal,
  type SectionChatTurnResult,
  type SectionChatView,
  type WorkTracker,
} from "@andy/contracts";
import {
  DomainError,
  PROPOSE_EDITS_TOOL,
  SECTION_CHAT_SYSTEM,
  requireCan,
  sectionChatMessages,
  sectionChatRefusal,
  sectionChatSections,
  sectionEditsFromChat,
  type SectionEditService,
  type SectionService,
} from "@andy/domain";
import { randomUUID } from "node:crypto";
import type { ChatService } from "./chat-service";
import { storedChatTurn } from "./stored-chat";

/**
 * Ask for changes (AI-742, ADR-0318): the one chat box on the Product and Architecture pages.
 * One ask from Andy, one streamed turn through the chat gateway (step `chat`, the model from
 * routing), then the conversation is stored on the project and each proposed section is stored
 * as an edit (source `chat`) through the section edit service, as a typed edit is (with a docs PR
 * open, that commits it to the PR branch). It never writes tickets. Owner only, as section edits are.
 *
 * Caps (ADR-0028): `SECTION_CHAT_LIMITS` per conversation (messages, characters, spend), the
 * gateway's per turn and one turn in flight per project. The turn itself is `storedChatTurn`.
 */

const OFF_NO_GATEWAY = "chat needs the spend ledger and a chat model";
const L = SECTION_CHAT_LIMITS;

export class SectionChatService {
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    private readonly tracker: Pick<WorkTracker, "getProject" | "updateProject">,
    private readonly sections: Pick<SectionService, "read">,
    private readonly edits: Pick<SectionEditService, "edit" | "discard">,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** The conversation, its proposals and whether chat is on now (and why not). */
  async view(projectId: string, actor: EventActor): Promise<SectionChatView> {
    const project = await this.ownProject(projectId, actor);
    const status = this.chat
      ? await this.chat.status(projectId, "chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    return { status, chat: project.sectionChat, proposals: project.sectionChatProposals };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(projectId: string, actor: EventActor, message: string): Promise<void> {
    const project = await this.ownProject(projectId, actor);
    const refused = sectionChatRefusal(project.sectionChat, message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. */
  async turn(
    projectId: string,
    actor: EventActor,
    message: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<SectionChatTurnResult> {
    const project = await this.ownProject(projectId, actor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    const stored = project.sectionChat;
    const refused = sectionChatRefusal(stored, message);
    if (refused) throw new DomainError("not_acceptable", refused);

    const pages = await Promise.all([
      this.sections.read(projectId, "product", actor),
      this.sections.read(projectId, "architecture", actor),
    ]);
    const views = [];
    for (const page of pages) {
      if (!page.readable) {
        return { kind: "failed", reason: `couldn't read the pages: ${page.problem}` };
      }
      views.push(...page.sections);
    }
    const sections = sectionChatSections(views);

    const result = await storedChatTurn<SectionChatEditsInput, SectionChatProposal[]>({
      chat: this.chat,
      projectId,
      step: "chat",
      stored,
      message,
      system: SECTION_CHAT_SYSTEM,
      outputTool: PROPOSE_EDITS_TOOL,
      hosts: [],
      messages: sectionChatMessages(stored, sections, message),
      limits: L,
      now: this.now,
      onEvent,
      parse: (input) => sectionEditsFromChat(input, sections),
      record: (expectedRev, chat, output) => this.record(projectId, expectedRev, chat, output),
      silentReply: "I proposed these edits.",
      droppedReason: "the chat was started over while the reply came in, so it was dropped",
      changedReason: "the chat changed just now: send your ask again",
    });
    if (result.kind !== "done") return result;
    const proposals = await this.apply(projectId, actor, result.value);
    return {
      kind: "done",
      reply: result.reply,
      stop: result.stop,
      chat: result.chat,
      proposals,
      problem: result.problem,
    };
  }

  /**
   * Keep or Discard one proposal. Keep marks it kept. Discard puts back the edit it replaced, or
   * removes the section's edit when there was none; refused once the section's edit changed since.
   */
  async act(
    projectId: string,
    actor: EventActor,
    proposalId: string,
    action: "keep" | "discard",
  ): Promise<SectionChatView> {
    requireCan(actor, "edit_sections", projectId);
    const project = await this.ownProject(projectId, actor);
    const proposal = project.sectionChatProposals.find((p) => p.id === proposalId);
    if (!proposal) throw new WorkTrackerError("not_found", "no such proposed edit");
    if (proposal.status === "failed" || proposal.status === "discarded") {
      throw new DomainError("not_acceptable", `this proposed edit is ${proposal.status} already`);
    }
    if (action === "discard") {
      const current = project.pendingSectionChanges.find((c) => c.sectionId === proposal.sectionId);
      if (current && current.markdown !== proposal.markdown) {
        throw new DomainError(
          "not_acceptable",
          "the section was edited since: discard it on the section instead",
        );
      }
      if (!current) {
        throw new DomainError(
          "not_acceptable",
          "the section has no stored edit now: it was sent in a docs PR or removed",
        );
      }
      if (proposal.replaced !== null) {
        const source = proposal.replacedSource ?? "owner";
        await this.edits.edit(projectId, proposal.sectionId, proposal.replaced, actor, source);
      } else {
        await this.edits.discard(projectId, proposal.sectionId, actor);
      }
    }
    const status = action === "keep" ? ("kept" as const) : ("discarded" as const);
    const proposals = await this.setStatus(projectId, [{ id: proposal.id, status, problem: null }]);
    return { ...(await this.view(projectId, actor)), proposals };
  }

  /** Starts the chat over: the conversation and its proposals go; stored edits stay. */
  async clear(projectId: string, actor: EventActor): Promise<void> {
    requireCan(actor, "edit_sections", projectId);
    await this.serial(projectId, async () => {
      const project = await this.ownProject(projectId, actor);
      if (project.sectionChat || project.sectionChatProposals.length > 0) {
        await this.tracker.updateProject(projectId, {
          sectionChat: null,
          sectionChatProposals: [],
        });
      }
    });
  }

  /** Writes the conversation and the new proposals while the stored `rev` is `expectedRev`. */
  private async record(
    projectId: string,
    expectedRev: string | null,
    chat: SectionChatView["chat"],
    output: { output: SectionChatEditsInput; runId: string } | null,
  ): Promise<{ stored: boolean; value: SectionChatProposal[] }> {
    return this.serial(projectId, () => this.recordNow(projectId, expectedRev, chat, output));
  }

  private async recordNow(
    projectId: string,
    expectedRev: string | null,
    chat: SectionChatView["chat"],
    output: { output: SectionChatEditsInput; runId: string } | null,
  ): Promise<{ stored: boolean; value: SectionChatProposal[] }> {
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const rev = project.sectionChat ? project.sectionChat.rev : null;
    if (rev !== expectedRev) return { stored: false, value: [] };
    const at = this.now().toISOString();
    const runId = output?.runId ?? "";
    const added: SectionChatProposal[] = (output?.output.edits ?? []).map((e) => ({
      id: randomUUID(),
      sectionId: e.sectionId,
      markdown: e.markdown,
      replaced: null,
      status: "proposed",
      problem: null,
      runId,
      at,
    }));
    await this.tracker.updateProject(projectId, {
      sectionChat: chat,
      ...(chat === null
        ? { sectionChatProposals: [] }
        : added.length > 0
          ? {
              sectionChatProposals: [...project.sectionChatProposals, ...added].slice(-L.proposals),
            }
          : {}),
    });
    return { stored: true, value: added };
  }

  /**
   * Stores each new proposal as the section's edit (source `chat`), noting the edit it replaced so
   * Discard can put it back. A refused one (a folder, over a cap, no repo) is marked failed.
   */
  private async apply(
    projectId: string,
    actor: EventActor,
    added: SectionChatProposal[],
  ): Promise<SectionChatProposal[]> {
    if (added.length === 0) return (await this.ownProject(projectId, actor)).sectionChatProposals;
    const updates: Array<
      Pick<SectionChatProposal, "id" | "status" | "problem" | "replaced" | "replacedSource">
    > = [];
    for (const p of added) {
      const before = (await this.ownProject(projectId, actor)).pendingSectionChanges.find(
        (c) => c.sectionId === p.sectionId,
      );
      try {
        await this.edits.edit(projectId, p.sectionId, p.markdown, actor, "chat");
        updates.push({
          id: p.id,
          status: "proposed",
          problem: null,
          replaced: before ? before.markdown : null,
          replacedSource: before ? before.source : null,
        });
      } catch (err) {
        const known = err instanceof DomainError || err instanceof WorkTrackerError;
        updates.push({
          id: p.id,
          status: "failed",
          problem: (known ? err.message : "couldn't store this edit").slice(0, 500),
          replaced: null,
          replacedSource: null,
        });
      }
    }
    return this.setStatus(projectId, updates);
  }

  private async setStatus(
    projectId: string,
    updates: Array<
      Pick<SectionChatProposal, "id" | "status" | "problem"> &
        Partial<Pick<SectionChatProposal, "replaced" | "replacedSource">>
    >,
  ): Promise<SectionChatProposal[]> {
    return this.serial(projectId, async () => {
      const project = await this.tracker.getProject(projectId);
      if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
      const byId = new Map(updates.map((u) => [u.id, u]));
      const proposals = project.sectionChatProposals.map((p) => {
        const u = byId.get(p.id);
        return u ? { ...p, ...u } : p;
      });
      await this.tracker.updateProject(projectId, { sectionChatProposals: proposals });
      return proposals;
    });
  }

  /**
   * Runs one read-modify-write of the project's chat and proposal list at a time per project, so
   * a Keep in one tab and a turn's write in another can't overwrite each other's change.
   */
  private serial<T>(projectId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.queues.get(projectId) ?? Promise.resolve();
    const run = prior.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(projectId, tail);
    void tail.then(() => {
      if (this.queues.get(projectId) === tail) this.queues.delete(projectId);
    });
    return run;
  }

  private async ownProject(projectId: string, actor: EventActor) {
    requireCan(actor, "edit_sections", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    return project;
  }
}
