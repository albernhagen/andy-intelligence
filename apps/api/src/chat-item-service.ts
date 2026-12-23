import {
  ITEM_CHAT_LIMITS,
  WorkTrackerError,
  type ChatAnchorRef,
  type ChatEvent,
  type CodeHost,
  type EventActor,
  type ItemChatStore,
  type ItemChatTurnResult,
  type ItemChatView,
  type MilestoneStore,
  type Run,
  type RunStore,
  type StoredChat,
  type StoredChatTaskLog,
  type WorkTracker,
} from "@andy/contracts";
import {
  CHAT_STEPS,
  chatAnchorOf,
  DomainError,
  ITEM_CHAT_SYSTEM,
  itemChatContext,
  itemChatMessages,
  itemChatRefusal,
  requireCan,
  wantsTaskLog,
  type ItemChatContextInput,
} from "@andy/domain";
import type { ChatService } from "./chat-service";
import { storedChatTurn } from "./stored-chat";

/**
 * Chat with Andy Intelligence (AI-645, ADR-0234): the drawer's chat, one stored conversation per
 * anchor (`project`, `ticket:<KEY>`, `run:<id>`, `milestone:<id>`). Each turn reads the anchor
 * again, builds its context pack (fields, why it needs Andy, the newest ticket events, the latest
 * agent task's report, the PR) and runs one inline turn through the chat gateway on step `chat`.
 * Inline only: no actions, no reads inside a turn (AI-646, AI-648). Owner only.
 *
 * The anchor must be in the project the caller named: a ticket by key in that project, a run or
 * milestone whose project is it. Anything else reads as not found, as a project the caller can't
 * read does (the `/api` and MCP project-access checks run first, AI-252).
 *
 * Caps (ADR-0028): `ITEM_CHAT_LIMITS` per conversation (messages, characters, spend), the
 * gateway's per turn and one turn in flight per project. The turn itself is `storedChatTurn`.
 *
 * A failed agent task's log (AI-647): when the anchor's run failed on the code host, the first
 * turn reads the end of its log (`ITEM_CHAT_LIMITS.logChars`) and stores it on the conversation;
 * later turns reuse it, so each conversation reads the code host at most once (the App's hourly
 * call limit is shared). A failed read is stored too, as no log. Start over reads it again.
 */

const OFF_NO_GATEWAY = "chat needs the spend ledger and a chat model";
const L = ITEM_CHAT_LIMITS;

/** What the turn sends: the context pack's parts and the drawer's label. */
interface Resolved {
  label: string;
  context: ItemChatContextInput;
}

/** The conversation as the browser and MCP see it: the stored task log stays on the server. */
const shown = ({ taskLog: _log, ...chat }: StoredChat): StoredChat => chat;

/** What the service reads the anchor from, and where it stores the conversations. */
export interface ItemChatStores {
  tracker: Pick<
    WorkTracker,
    "getProject" | "getTicketByKey" | "getTicket" | "listEvents" | "getLatestPullRequest"
  >;
  runs: Pick<RunStore, "get" | "listForTicket">;
  /** Null: no milestone store in this deployment; a milestone anchor reads as not found. */
  milestones: Pick<MilestoneStore, "get"> | null;
  chats: ItemChatStore;
  /** Null: no code host connected; a failed task's log isn't read. */
  codeHost?: Pick<CodeHost, "workflowRunLog"> | null;
}

export class ItemChatService {
  private readonly tracker: ItemChatStores["tracker"];
  private readonly runs: ItemChatStores["runs"];
  private readonly milestones: ItemChatStores["milestones"];
  private readonly store: ItemChatStore;
  private readonly codeHost: Pick<CodeHost, "workflowRunLog"> | null;

  constructor(
    stores: ItemChatStores,
    /** Null: no spend ledger or chat model in this deployment; chat is off. */
    private readonly chat: ChatService | null,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.tracker = stores.tracker;
    this.runs = stores.runs;
    this.milestones = stores.milestones;
    this.store = stores.chats;
    this.codeHost = stores.codeHost ?? null;
  }

  /** The anchor's conversation and whether chat is on now (and why not). */
  async view(projectId: string, actor: EventActor, anchor: ChatAnchorRef): Promise<ItemChatView> {
    const { label } = await this.resolve(projectId, actor, anchor);
    const status = this.chat
      ? await this.chat.status(projectId, "chat")
      : { on: false as const, reason: OFF_NO_GATEWAY };
    return {
      anchor,
      label,
      status,
      chat: await this.store.get(projectId, anchor).then((c) => c && shown(c)),
    };
  }

  /** Throws what `turn` would refuse before any call, so a route can answer it as plain HTTP. */
  async check(
    projectId: string,
    actor: EventActor,
    anchor: ChatAnchorRef,
    message: string,
  ): Promise<void> {
    await this.resolve(projectId, actor, anchor);
    const refused = itemChatRefusal(await this.store.get(projectId, anchor), message);
    if (refused) throw new DomainError("not_acceptable", refused);
  }

  /** Runs one turn; `onEvent` gets reply text as it streams. */
  async turn(
    projectId: string,
    actor: EventActor,
    anchor: ChatAnchorRef,
    message: string,
    onEvent: (event: ChatEvent) => void,
  ): Promise<ItemChatTurnResult> {
    const { context } = await this.resolve(projectId, actor, anchor);
    if (!this.chat) return { kind: "off", reason: OFF_NO_GATEWAY };
    const stored = await this.store.get(projectId, anchor);
    const refused = itemChatRefusal(stored, message);
    if (refused) throw new DomainError("not_acceptable", refused);
    const taskLog = stored?.taskLog ?? (await this.readTaskLog(context.run));

    const result = await storedChatTurn<never, null>({
      chat: this.chat,
      projectId,
      step: "chat",
      stored,
      message,
      ...(taskLog && !stored?.taskLog ? { keep: { taskLog } } : {}),
      system: ITEM_CHAT_SYSTEM,
      hosts: [],
      messages: itemChatMessages(stored, itemChatContext({ ...context, taskLog }), message),
      limits: L,
      now: this.now,
      onEvent,
      parse: () => ({ output: null, problem: null }),
      record: async (expectedRev, chat) => ({
        stored: await this.store.put(projectId, anchor, chat, expectedRev),
        value: null,
      }),
      silentReply: "(No reply.)",
      droppedReason: "the chat was started over while the reply came in, so it was dropped",
      changedReason: "the chat changed just now: send your message again",
    });
    if (result.kind !== "done") return result;
    return { kind: "done", reply: result.reply, stop: result.stop, chat: shown(result.chat) };
  }

  /** The end of a failed task's log, read once (AI-647); null when the run wants none. */
  private async readTaskLog(run: Run | null | undefined): Promise<StoredChatTaskLog | null> {
    if (!this.codeHost || !wantsTaskLog(run)) return null;
    const { repo, externalId } = run.executor;
    const text = await this.codeHost.workflowRunLog(repo, externalId, L.logChars).catch(() => null);
    return {
      runId: run.id,
      text: text?.slice(-L.logChars) ?? null,
      readAt: this.now().toISOString(),
    };
  }

  /** Start over: the anchor's conversation goes. */
  async clear(projectId: string, actor: EventActor, anchor: ChatAnchorRef): Promise<void> {
    await this.resolve(projectId, actor, anchor);
    // A turn that lands meanwhile changes `rev`; read again and retry once.
    for (let i = 0; i < 2; i++) {
      const stored = await this.store.get(projectId, anchor);
      if (!stored || (await this.store.put(projectId, anchor, null, stored.rev))) return;
    }
    throw new DomainError("run_limit", "the chat changed just now: start over again");
  }

  /** The owner check, then the anchor read from the project: its label and context. */
  private async resolve(
    projectId: string,
    actor: EventActor,
    ref: ChatAnchorRef,
  ): Promise<Resolved> {
    requireCan(actor, "chat", projectId);
    const project = await this.tracker.getProject(projectId);
    if (!project) throw new WorkTrackerError("not_found", `project ${projectId} not found`);
    const anchor = chatAnchorOf(ref);
    const missing = () =>
      new WorkTrackerError("not_found", `no ${anchor.kind} ${ref} in ${project.key}`);
    switch (anchor.kind) {
      case "project":
        return { label: `${project.key}: ${project.name}`, context: { project } };
      case "ticket": {
        const ticket = await this.tracker.getTicketByKey(projectId, anchor.key);
        if (!ticket) throw missing();
        const [events, pr, runs] = await Promise.all([
          this.tracker.listEvents(projectId, ticket.id),
          this.tracker.getLatestPullRequest(projectId, ticket.id),
          this.runs.listForTicket(projectId, ticket.id),
        ]);
        const run = runs.find((r) => !(CHAT_STEPS as readonly string[]).includes(r.step)) ?? null;
        return {
          label: `${ticket.key}: ${ticket.title}`,
          context: { project, ticket, events, pr, run },
        };
      }
      case "run": {
        const run = await this.runs.get(anchor.runId);
        if (!run || run.projectId !== projectId) throw missing();
        const ticket = run.ticketId ? await this.tracker.getTicket(projectId, run.ticketId) : null;
        const pr = ticket ? await this.tracker.getLatestPullRequest(projectId, ticket.id) : null;
        return {
          label: ticket ? `${run.step} task on ${ticket.key}` : `${run.step} task`,
          context: { project, ticket, pr, run },
        };
      }
      case "milestone": {
        const milestone = await this.milestones?.get(projectId, anchor.milestoneId);
        if (!milestone) throw missing();
        return { label: `Milestone: ${milestone.name}`, context: { project, milestone } };
      }
    }
  }
}
